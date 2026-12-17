import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  asRecord,
  findAuditReport,
  hasZeroOtherIssues,
} from "./fallow-audit-report.ts";
import { type MovedEntries, readMovedEntries } from "./fallow-entry-moves.ts";
import {
  type Env,
  runFallowProcess,
  withoutRepositoryLocation,
} from "./fallow-process.ts";
import {
  allowedUpgradePatterns,
  ruleSeverityPrefix,
} from "./fallow-upgrade-allowance.ts";
import { type EntryRefusal, refusalOf, runEntry } from "./refusal-entry.ts";

const check = "quality:fallow:gate";
const remoteMain = "origin/main";
const common = ["--baseline-mode", "identity", "--quiet"];
const usage = `Usage: bun run ${check} [--staged]\n`;
const noCommitNotice = `${check}: no commit exists yet, so the Fallow diff gate has nothing to compare; commit once to enable diff checks.`;
const protectedRules = new Set(["weakened-tests", "added-suppression"]);
const ignorePatternEvidence =
  /^(ignorePatterns|entry|boundaries\.coverage\.allowUnmatched):\s*\+\s*(.+)$/u;

export type Finished = {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
};
export type Written = (text: string) => void;
export type GatePlan = {
  readonly base: string;
  readonly notice: string | null;
};

const gitTimeoutMilliseconds = 15_000;
const gitHardening: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

function git(
  root: string,
  args: readonly string[],
  env: Env = process.env,
  extra: Readonly<Record<string, string>> = {},
): Finished {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: { ...withoutRepositoryLocation(env), ...gitHardening, ...extra },
    stdout: "pipe",
    stderr: "pipe",
    timeout: gitTimeoutMilliseconds,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout)
    throw failure(
      `git ${args[0] ?? ""} did not finish within ${gitTimeoutMilliseconds} ms.`,
      "resolve the Git lock or slow disk, then run the check again.",
    );
  return {
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
    code: result.exitCode,
  };
}

function hasRemoteMain(root: string, env: Env = process.env): boolean {
  const ref = `refs/remotes/${remoteMain}^{commit}`;
  return git(root, ["rev-parse", "--verify", "--quiet", ref], env).code === 0;
}

function hasHeadCommit(root: string, env: Env = process.env): boolean {
  return (
    git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], env)
      .code === 0
  );
}

const fallowGateRefusal: EntryRefusal = {
  check,
  repair: `resolve the git or Fallow error the message names, then run bun run ${check} again from the repository root.`,
  exitCode: 2,
};

function failure(reason: string, repair: string, cause?: unknown): Error {
  return new Error(
    `${check}: ${reason} Repair: ${repair}`,
    cause === undefined ? undefined : { cause },
  );
}

export function planGate(
  root: string,
  head: string,
  env: Env = process.env,
): GatePlan {
  if (!hasRemoteMain(root, env))
    return {
      base: "HEAD",
      notice: `${check}: ${remoteMain} is missing, so the Fallow gate compares with HEAD only (this repository has no remote main to compare with). Repair: run git fetch origin main to compare with the merge base.`,
    };
  const mergeBase = git(root, ["merge-base", remoteMain, head], env);
  if (mergeBase.code !== 0 || mergeBase.stdout === "")
    throw failure(
      `${remoteMain} shares no history with ${head}.`,
      "fetch full history with git fetch --unshallow origin main, then run the check again.",
    );
  return { base: mergeBase.stdout, notice: null };
}

async function runFallow(
  root: string,
  tree: string,
  args: readonly string[],
  env: Env = withoutRepositoryLocation(process.env),
): Promise<Finished> {
  const fallow = join(root, "node_modules/.bin/fallow");
  if (!existsSync(fallow))
    throw failure(
      `${fallow} is missing.`,
      "run bun install --frozen-lockfile, then run the check again.",
    );
  return await runFallowProcess(fallow, tree, args, env, failure);
}

function mergeParents(root: string): string[] {
  const path = git(root, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout;
  const file = path.startsWith("/") ? path : join(root, path);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

// Platform: Bun and TypeScript resolve static relative imports from the file's folder, so this
// script mirrors scripts/git-environment.ts while running at generated-repository/scripts/ and scripts/.
const unsetIndexRepair = "or unset GIT_INDEX_FILE to check the default index.";

function stagedIndexOverride(
  root: string,
  env: Env,
): Readonly<Record<string, string>> {
  const indexFile = env.GIT_INDEX_FILE;
  if (!indexFile) return {};
  const named = `GIT_INDEX_FILE ${JSON.stringify(indexFile)}`;
  const gitDir = git(root, ["rev-parse", "--absolute-git-dir"], env);
  if (gitDir.code !== 0 || !gitDir.stdout)
    throw failure(
      `${named} cannot be checked: git rev-parse --absolute-git-dir exited ${String(gitDir.code)} in ${root}.`,
      `run the check inside the repository whose index GIT_INDEX_FILE names, ${unsetIndexRepair}`,
    );
  const resolved = resolve(root, indexFile);
  const realDir = realpathSync(gitDir.stdout);
  const repair = `point GIT_INDEX_FILE at an index file inside ${realDir}, ${unsetIndexRepair}`;
  if (!existsSync(resolved))
    throw failure(`${named} names ${resolved}, which does not exist.`, repair);
  const realIndex = realpathSync(resolved);
  if (!realIndex.startsWith(`${realDir}${sep}`))
    throw failure(
      `${named} resolves to ${realIndex}, outside the git folder ${realDir}.`,
      repair,
    );
  return { GIT_INDEX_FILE: realIndex };
}

function stagedTree(
  root: string,
  env: Env,
  override: Readonly<Record<string, string>>,
): string {
  const tree = git(root, ["write-tree"], env, override);
  if (tree.code !== 0)
    throw failure(
      `git could not write the staged tree: ${tree.stderr}.`,
      "resolve the unmerged paths, stage the result, then run the check again.",
    );
  return tree.stdout;
}

function stagedCommit(root: string, tree: string): string {
  const parents = ["HEAD", ...mergeParents(root)].flatMap((parent) => [
    "-p",
    parent,
  ]);
  const commit = git(root, [
    "-c",
    "user.name=fallow-gate",
    "-c",
    "user.email=fallow-gate@local",
    "commit-tree",
    ...parents,
    "-m",
    "pre-commit fallow audit",
    tree,
  ]);
  if (commit.code !== 0)
    throw failure(
      `git could not commit the staged tree: ${commit.stderr}.`,
      "fix the Git error above, then run the check again.",
    );
  return commit.stdout;
}

function removeScratch(root: string, scratch: string, tree: string): void {
  const link = join(tree, "node_modules");
  if (existsSync(link) && lstatSync(link).isSymbolicLink()) rmSync(link);
  const removed = git(
    root,
    ["worktree", "remove", "--force", tree],
    withoutRepositoryLocation(process.env),
  );
  if (removed.code !== 0)
    process.stderr.write(
      `${check}: could not remove the temporary worktree ${tree}. Repair: run git worktree prune.\n`,
    );
  rmSync(scratch, { force: true, recursive: true });
}

function auditArgs(mode: readonly string[], allowed: Allowance): string[] {
  return [...mode, ...common, ...(allows(allowed) ? ["--format", "json"] : [])];
}

async function gateStagedTree(
  root: string,
  say: Written,
  env: Env,
): Promise<Finished> {
  const override = stagedIndexOverride(root, env);
  if (!hasRemoteMain(root, env) && !hasHeadCommit(root, env)) {
    say(noCommitNotice);
    return { stdout: "", stderr: "", code: 0 };
  }
  const staged = stagedTree(root, env, override);
  if (!hasRemoteMain(root, env)) {
    const audit = planGate(root, "HEAD", env);
    say(audit.notice ?? "");
    const allowed = allowedPatterns(
      root,
      audit.base,
      "HEAD",
      env,
      false,
      staged,
    );
    const stagedEnv = { ...withoutRepositoryLocation(env), ...override };
    return acceptAllowedFindings(
      await runFallow(root, root, auditArgs(["--staged"], allowed), stagedEnv),
      allowed,
    );
  }
  const commit = stagedCommit(root, staged);
  const audit = planGate(root, commit, env);
  const allowed = allowedPatterns(root, audit.base, commit, env, false, staged);
  const scratch = mkdtempSync(join(tmpdir(), "fallow-audit-"));
  const tree = join(scratch, "tree");
  try {
    const added = git(
      root,
      [
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "add",
        "--quiet",
        "--detach",
        tree,
        commit,
      ],
      withoutRepositoryLocation(env),
    );
    if (added.code !== 0)
      throw failure(
        `git could not open the staged tree in a temporary worktree: ${added.stderr}.`,
        "run git worktree prune, then run the check again.",
      );
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));
    const args = auditArgs(["--base", audit.base], allowed);
    return acceptAllowedFindings(
      await runFallow(root, tree, args, withoutRepositoryLocation(env)),
      allowed,
    );
  } finally {
    removeScratch(root, scratch, tree);
  }
}

type Allowance = {
  readonly upgrade: ReadonlySet<string>;
  readonly moved: MovedEntries;
};

function allows(allowance: Allowance): boolean {
  return allowance.upgrade.size > 0 || allowance.moved.size > 0;
}

function allowedPatterns(
  root: string,
  base: string,
  head: string,
  env: Env,
  clean: boolean,
  stagedTree?: string,
): Allowance {
  const read = (args: readonly string[]) => git(root, args, env);
  const upgrade = allowedUpgradePatterns({
    root,
    base,
    head,
    env,
    checkWorkingTreeClean: clean,
    stagedTree,
    git: read,
  });
  if (!upgrade.ok) throw failure(upgrade.reason, upgrade.repair, upgrade.cause);
  if (
    clean &&
    read(["diff", "--quiet", head, "--", ".fallowrc.json"]).code !== 0
  )
    return { upgrade: upgrade.value, moved: new Map() };
  return {
    upgrade: upgrade.value,
    moved: readMovedEntries(read, base, stagedTree ?? head),
  };
}

function isAllowedIgnoreFinding(
  entry: unknown,
  allowed: ReadonlySet<string>,
  moved: MovedEntries,
): boolean {
  const f = asRecord(entry);
  if (
    f?.rule !== "weakened-tests" ||
    f.path !== ".fallowrc.json" ||
    typeof f.evidence !== "string"
  )
    return false;
  if (f.kind === "ignore-pattern") {
    const m = ignorePatternEvidence.exec(f.evidence);
    if (!m?.[1] || !m[2]) return false;
    if (moved.get(m[1])?.has(m[2].trim())) return true;
    const key =
      m[1] === "ignorePatterns" ? m[2].trim() : `${m[1]}: ${m[2].trim()}`;
    return allowed.has(key);
  }
  if (f.kind === "rule-severity") {
    const ev = f.evidence.trim();
    const rule = ev.split(":")[0]?.trim() ?? "";
    return (
      !protectedRules.has(rule) && allowed.has(`${ruleSeverityPrefix}${ev}`)
    );
  }
  return false;
}

function onlyAllowedIgnoreFindings(
  stdout: string,
  allowance: Allowance,
): boolean {
  if (!allows(allowance)) return false;
  const parsed = findAuditReport(stdout);
  if (parsed?.verdict !== "fail" || !hasZeroOtherIssues(parsed)) return false;
  const diffRisk = asRecord(parsed.diff_risk);
  const findings = Array.isArray(diffRisk?.findings) ? diffRisk.findings : [];
  return (
    findings.length > 0 &&
    findings.every((entry) =>
      isAllowedIgnoreFinding(entry, allowance.upgrade, allowance.moved),
    )
  );
}

function acceptAllowedFindings(result: Finished, allowed: Allowance): Finished {
  if (result.code !== 0 && onlyAllowedIgnoreFindings(result.stdout, allowed))
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  return result;
}

export async function runFallowGate(
  args: readonly string[],
  root: string,
  say: Written = (text) => process.stderr.write(`${text}\n`),
  env: Env = process.env,
): Promise<Finished> {
  const staged = args[0] === "--staged";
  if (args.length > 1 || (args.length === 1 && !staged))
    return { stdout: "", stderr: usage, code: 2 };
  try {
    const tree = realpathSync(root);
    if (staged) return await gateStagedTree(tree, say, env);
    if (!hasRemoteMain(tree, env) && !hasHeadCommit(tree, env)) {
      say(noCommitNotice);
      return { stdout: "", stderr: "", code: 0 };
    }
    const audit = planGate(tree, "HEAD", env);
    if (audit.notice !== null) say(audit.notice);
    const allowed = allowedPatterns(tree, audit.base, "HEAD", env, true);
    const result = await runFallow(
      tree,
      tree,
      ["--base", audit.base, ...common, "--format", "json"],
      withoutRepositoryLocation(env),
    );
    return acceptAllowedFindings(result, allowed);
  } catch (error) {
    const stderr = `${refusalOf(error, fallowGateRefusal)}\n`;
    return { stdout: "", stderr, code: 2 };
  }
}

if (import.meta.main)
  await runEntry(fallowGateRefusal, async () => {
    const result = await runFallowGate(process.argv.slice(2), process.cwd());
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code;
  });
