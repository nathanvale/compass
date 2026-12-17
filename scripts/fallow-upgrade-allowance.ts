import { asRecord } from "./fallow-audit-report.ts";
import type { Env } from "./fallow-process.ts";
import { readRootFile } from "./root-file.ts";

const upgradeIgnoreEnv = "TEMPLATE_UPGRADE_FALLOW_IGNORE_PATTERNS";
const fallowConfigFile = ".fallowrc.json";
const templateRecordFiles = [".template.json", ".cli-design-template.json"];
const upgradeSkipListLine = /^\s*-\s+adds `([^`]+)` to Fallow's skip list\s*$/u;
const upgradeRuleLine = /^\s*-\s+relaxes `([^`]+)` in Fallow's rules\s*$/u;
const envRepair = `unset ${upgradeIgnoreEnv} or set it to a JSON array of non-empty strings, then run the check again.`;
const ruleSeverityRank: Readonly<Record<string, number>> = {
  off: 0,
  warn: 1,
  error: 2,
};

export const ruleSeverityPrefix = "rule-severity: ";

type GitRead = (args: readonly string[]) => {
  readonly stdout: string;
  readonly code: number;
};

type AllowanceFailure = {
  readonly ok: false;
  readonly reason: string;
  readonly repair: string;
  readonly cause?: unknown;
};

type ParsedValue<T> =
  | { readonly ok: true; readonly value: T }
  | AllowanceFailure;

type UpgradeAllowanceOptions = {
  readonly root: string;
  readonly base: string;
  readonly head: string;
  readonly env: Env;
  readonly checkWorkingTreeClean: boolean;
  readonly stagedTree?: string | undefined;
  readonly git: GitRead;
};

function errorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim() === "" ? "parse failed" : message.trim();
}

function parseUpgradeIgnoreEnv(env: Env): ParsedValue<ReadonlySet<string>> {
  const raw = env[upgradeIgnoreEnv];
  if (raw === undefined || raw === "") return { ok: true, value: new Set() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      reason: `${upgradeIgnoreEnv} is not valid JSON: ${errorDetail(error)}.`,
      repair: envRepair,
      cause: error,
    };
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry): entry is string => typeof entry === "string" && entry !== "",
    )
  ) {
    return {
      ok: false,
      reason: `${upgradeIgnoreEnv} must be a JSON array of non-empty strings.`,
      repair: envRepair,
    };
  }
  return { ok: true, value: new Set(parsed) };
}

function parseTemplateRevision(
  text: string,
  source: string,
): ParsedValue<string | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      reason: `${source} is not valid JSON: ${errorDetail(error)}.`,
      repair: `fix the JSON syntax in ${source}, then run the check again.`,
      cause: error,
    };
  }
  const revText = asRecord(parsed)?.templateRevision;
  return {
    ok: true,
    value: typeof revText === "string" && revText !== "" ? revText : undefined,
  };
}

function readTemplateRevisionAt(
  git: GitRead,
  rev: string,
): ParsedValue<string | undefined> {
  for (const file of templateRecordFiles) {
    const shown = git(["show", `${rev}:${file}`]);
    if (shown.code !== 0) continue;
    const parsed = parseTemplateRevision(shown.stdout, `${rev}:${file}`);
    if (!parsed.ok || parsed.value !== undefined) return parsed;
  }
  return { ok: true, value: undefined };
}

function rootFileFailure(file: string, error: unknown): AllowanceFailure {
  const detail = errorDetail(error);
  const marker = " Repair: ";
  const at = detail.indexOf(marker);
  if (at >= 0) {
    return {
      ok: false,
      reason: detail.slice(0, at),
      repair: detail.slice(at + marker.length),
      cause: error,
    };
  }
  return {
    ok: false,
    reason: `cannot read ${file}: ${detail}.`,
    repair: `replace ${file} with a regular file inside the repository root, then run the check again.`,
    cause: error,
  };
}

function readWorkingTreeTemplateRevision(
  root: string,
): ParsedValue<string | undefined> {
  for (const file of templateRecordFiles) {
    let entry: { readonly bytes: Buffer; readonly mode: number } | undefined;
    try {
      entry = readRootFile(root, file, "bun run quality:fallow:gate");
    } catch (error) {
      return rootFileFailure(file, error);
    }
    if (entry === undefined) continue;
    const parsed = parseTemplateRevision(entry.bytes.toString("utf8"), file);
    if (!parsed.ok || parsed.value !== undefined) return parsed;
  }
  return { ok: true, value: undefined };
}

function isUncommittedUpgrade(
  root: string,
  git: GitRead,
  stagedTree: string | undefined,
): ParsedValue<boolean> {
  const headRev = readTemplateRevisionAt(git, "HEAD");
  if (!headRev.ok) return headRev;
  const candidateRev =
    stagedTree !== undefined
      ? readTemplateRevisionAt(git, stagedTree)
      : readWorkingTreeTemplateRevision(root);
  if (!candidateRev.ok) return candidateRev;
  return {
    ok: true,
    value:
      candidateRev.value !== undefined && candidateRev.value !== headRev.value,
  };
}

function parseUpgradeCommitPatterns(body: string): string[] {
  const entries: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const skip = upgradeSkipListLine.exec(line)?.[1];
    if (skip !== undefined) entries.push(skip);
    const rule = upgradeRuleLine.exec(line)?.[1];
    if (rule !== undefined) entries.push(`${ruleSeverityPrefix}${rule}`);
  }
  return entries;
}

function readStringArray(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string[] {
  const value = record?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string => typeof entry === "string" && entry !== "",
  );
}

function parseFallowConfig(
  text: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (text === undefined) return undefined;
  try {
    return asRecord(Bun.JSONC.parse(text));
  } catch {
    return undefined;
  }
}

function readFallowPatterns(
  config: Readonly<Record<string, unknown>> | undefined,
): ReadonlySet<string> {
  if (config === undefined) return new Set();
  const boundaries = asRecord(config.boundaries);
  const coverage =
    boundaries === undefined ? undefined : asRecord(boundaries.coverage);
  return new Set([
    ...readStringArray(config, "ignorePatterns"),
    ...readStringArray(config, "entry").map((entry) => `entry: ${entry}`),
    ...readStringArray(coverage, "allowUnmatched").map(
      (entry) => `boundaries.coverage.allowUnmatched: ${entry}`,
    ),
  ]);
}

function readFallowRules(
  config: Readonly<Record<string, unknown>> | undefined,
): ReadonlyMap<string, string> {
  const rules = config === undefined ? undefined : asRecord(config.rules);
  if (rules === undefined) return new Map();
  const result = new Map<string, string>();
  for (const [rule, value] of Object.entries(rules)) {
    if (typeof value === "string" && Object.hasOwn(ruleSeverityRank, value))
      result.set(rule, value);
  }
  return result;
}

function commitAddedFallowEntries(
  git: GitRead,
  sha: string,
): ReadonlySet<string> {
  const afterShow = git(["show", `${sha}:${fallowConfigFile}`]);
  if (afterShow.code !== 0) return new Set();
  const beforeShow = git(["show", `${sha}^:${fallowConfigFile}`]);
  const beforeConfig = parseFallowConfig(
    beforeShow.code === 0 ? beforeShow.stdout : undefined,
  );
  const afterConfig = parseFallowConfig(afterShow.stdout);
  const beforePatterns = readFallowPatterns(beforeConfig);
  const added = new Set<string>();
  for (const pattern of readFallowPatterns(afterConfig)) {
    if (!beforePatterns.has(pattern)) added.add(pattern);
  }
  const beforeRules = readFallowRules(beforeConfig);
  const afterRules = readFallowRules(afterConfig);
  for (const [rule, oldSeverity] of beforeRules) {
    const newSeverity = afterRules.get(rule);
    if (newSeverity === undefined) continue;
    const oldRank = ruleSeverityRank[oldSeverity];
    const newRank = ruleSeverityRank[newSeverity];
    if (oldRank !== undefined && newRank !== undefined && newRank < oldRank)
      added.add(
        `${ruleSeverityPrefix}${rule}: ${oldSeverity} -> ${newSeverity}`,
      );
  }
  return added;
}

function commitChangedTemplateRevision(
  git: GitRead,
  sha: string,
): ParsedValue<boolean> {
  const after = readTemplateRevisionAt(git, sha);
  if (!after.ok) return after;
  if (after.value === undefined) return { ok: true, value: false };
  const parent = git(["rev-parse", "--verify", "--quiet", `${sha}^`]);
  if (parent.code !== 0) return { ok: true, value: true };
  const before = readTemplateRevisionAt(git, `${sha}^`);
  if (!before.ok) return before;
  return { ok: true, value: before.value !== after.value };
}

function collectCommitPatterns(
  git: GitRead,
  sha: string,
  allowed: Set<string>,
): AllowanceFailure | undefined {
  const changed = commitChangedTemplateRevision(git, sha);
  if (!changed.ok) return changed;
  if (!changed.value) return undefined;
  const body = git(["log", "-1", "--format=%B", sha]);
  if (body.code !== 0) return undefined;
  const listed = parseUpgradeCommitPatterns(body.stdout);
  if (listed.length === 0) return undefined;
  const added = commitAddedFallowEntries(git, sha);
  for (const entry of listed) {
    if (!added.has(entry)) {
      return {
        ok: false,
        reason: `upgrade commit ${sha.slice(0, 7)} lists "${entry}" in its message, but its ${fallowConfigFile} diff does not add it.`,
        repair: `remove "${entry}" from the commit message or apply the Template upgrade change to ${fallowConfigFile} in that commit, then run the check again.`,
      };
    }
    allowed.add(entry);
  }
  return undefined;
}

function readCommitUpgradePatterns(
  git: GitRead,
  base: string,
  head: string,
): ParsedValue<ReadonlySet<string>> {
  const commits = git([
    "log",
    "--format=%H",
    `${base}..${head}`,
    "--",
    ...templateRecordFiles,
  ]);
  if (commits.code !== 0 || commits.stdout === "")
    return { ok: true, value: new Set() };
  const allowed = new Set<string>();
  for (const sha of commits.stdout.split(/\r?\n/).filter(Boolean)) {
    const refused = collectCommitPatterns(git, sha, allowed);
    if (refused !== undefined) return refused;
  }
  return { ok: true, value: allowed };
}

function committedUpgradePatterns(
  options: UpgradeAllowanceOptions,
  requireCleanWorkingTree: boolean,
): ParsedValue<ReadonlySet<string>> {
  if (options.base === options.head) return { ok: true, value: new Set() };
  const baseRev = readTemplateRevisionAt(options.git, options.base);
  if (!baseRev.ok) return baseRev;
  const headRev = readTemplateRevisionAt(options.git, options.head);
  if (!headRev.ok) return headRev;
  if (!baseRev.value || !headRev.value || baseRev.value === headRev.value)
    return { ok: true, value: new Set() };
  if (
    requireCleanWorkingTree &&
    options.git(["diff", "--quiet", options.head, "--", fallowConfigFile])
      .code !== 0
  )
    return { ok: true, value: new Set() };
  return readCommitUpgradePatterns(options.git, options.base, options.head);
}

export function allowedUpgradePatterns(
  options: UpgradeAllowanceOptions,
): ParsedValue<ReadonlySet<string>> {
  const fromEnv = parseUpgradeIgnoreEnv(options.env);
  if (!fromEnv.ok) return fromEnv;
  const uncommitted = isUncommittedUpgrade(
    options.root,
    options.git,
    options.stagedTree,
  );
  if (!uncommitted.ok) return uncommitted;
  if (uncommitted.value && fromEnv.value.size > 0) {
    const committed = committedUpgradePatterns(options, false);
    if (!committed.ok) return committed;
    return { ok: true, value: new Set([...committed.value, ...fromEnv.value]) };
  }
  return committedUpgradePatterns(options, options.checkWorkingTreeClean);
}
