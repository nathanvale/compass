import { gitEnvironment } from "./git-environment.ts";

type BranchChanges = {
  readonly mergeBase: string;
  readonly changedPaths: readonly string[];
  readonly git: (...args: readonly string[]) => string;
};

type BranchRequest = {
  readonly root: string;
  readonly base: string;
  readonly head?: string;
  readonly rerun: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

const gitMilliseconds = 4_000;
const gitMaxBufferBytes = 16 * 1024 * 1024;

function validateRevision(
  name: "base" | "head",
  value: string,
  rerun: string,
): void {
  if (value === "" || value.startsWith("-") || /[\0\r\n\s]/.test(value))
    throw new Error(
      `Invalid ${name} revision ${JSON.stringify(value)}. Repair: pass a valid Git revision (for example origin/main or HEAD), then run ${rerun} again.`,
    );
}

export function zeroSeparated(text: string): string[] {
  return text.split("\0").filter((path) => path !== "");
}

export function branchGit({
  root,
  base,
  rerun,
  env: rawEnv = process.env,
}: BranchRequest): (...args: readonly string[]) => string {
  const env = gitEnvironment(rawEnv);
  return (...args: readonly string[]): string => {
    const run = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: gitMilliseconds,
      maxBuffer: gitMaxBufferBytes,
      killSignal: "SIGKILL",
    });
    if (run.exitedDueToTimeout)
      throw new Error(
        `git ${args[0] ?? ""} did not finish within ${gitMilliseconds} ms. Repair: resolve the Git lock or slow disk, then run ${rerun} again.`,
      );
    if (run.signalCode !== null && run.signalCode !== undefined)
      throw new Error(
        `git ${args[0] ?? ""} stopped on signal ${run.signalCode}. Repair: run ${rerun} again.`,
      );
    if (run.exitCode === 0) return run.stdout.toString();
    if (args[0] === "cat-file")
      throw new Error(
        `Base ${JSON.stringify(base)} is missing. Repair: Push main first: run bun run check, then git push -u origin main; rerun bun run check:pr after the push. Or pass a base with BASE=<commit> ${rerun} (or bun run check:pr).`,
      );
    throw new Error(
      `git ${args.join(" ")} exited ${run.exitCode}: ${run.stderr.toString().trim()}. Repair: fetch ${base} with full history, then run ${rerun} again.`,
    );
  };
}

export function changedPathsIn(
  git: (...args: readonly string[]) => string,
): (...range: readonly string[]) => string[] {
  return (...range: readonly string[]): string[] =>
    zeroSeparated(
      git(
        "diff",
        "--ignore-submodules=none",
        "--no-renames",
        "-z",
        "--name-only",
        "--no-relative",
        ...range,
      ),
    );
}

export function branchChanges(request: BranchRequest): BranchChanges {
  const head = request.head ?? "HEAD";
  validateRevision("base", request.base, request.rerun);
  validateRevision("head", head, request.rerun);
  const git = branchGit(request);
  git("cat-file", "-e", `${request.base}^{commit}`);
  const mergeBase = git("merge-base", request.base, head).trim();
  const changed = changedPathsIn(git);
  return {
    mergeBase,
    changedPaths: [
      ...new Set([
        ...changed(mergeBase, head),
        ...changed("--cached", mergeBase),
        ...changed(mergeBase),
      ]),
    ],
    git,
  };
}
