import { gitEnvironment } from "./git-environment.ts";

const gitMilliseconds = 4_000;
const gitMaxBufferBytes = 16 * 1024 * 1024;
const defaultBase = "origin/main";
const missingRevision = 1;

function isValidRevision(revision: string): boolean {
  return (
    revision.length > 0 &&
    !revision.startsWith("-") &&
    !/[\0\r\n\s]/.test(revision)
  );
}

export function skipBranchGatesNotice(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (env.BRANCH_GATES === "required") return undefined;
  const base =
    env.BASE === undefined || env.BASE === "" ? defaultBase : env.BASE;
  if (!isValidRevision(base)) return undefined;
  const run = Bun.spawnSync(
    ["git", "rev-parse", "--verify", "--quiet", `${base}^{commit}`],
    {
      cwd: root,
      env: gitEnvironment(env),
      stdout: "ignore",
      stderr: "ignore",
      timeout: gitMilliseconds,
      maxBuffer: gitMaxBufferBytes,
      killSignal: "SIGKILL",
    },
  );
  if (
    run.exitedDueToTimeout ||
    (run.signalCode !== null && run.signalCode !== undefined)
  )
    return undefined;
  if (run.exitCode !== missingRevision) return undefined;
  return `Notice: bun run check skipped the branch gates (changesets, recorded health sizes, names against the base, commit labels and template-owned paths) because the base ${JSON.stringify(base)} is missing. To run them, push main with git push -u origin main, or pass BASE=<commit>; bun run check:pr runs them and refuses without a base.`;
}

if (import.meta.main) {
  const notice = skipBranchGatesNotice(process.cwd(), process.env);
  if (notice === undefined) process.exitCode = 1;
  else process.stderr.write(`${notice}\n`);
}
