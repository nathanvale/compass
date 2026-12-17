import type { ProgramResult } from "agent-cli-kernel";
import { programDetails } from "agent-cli-kernel/addons/programs";
import type { MailRefusal, MailRefusalCode } from "./attachment.ts";
import { readRuleRecord } from "../portal/rules.ts";

const controlCharacterPattern = /\p{Cc}/u;
const credentialErrorPattern =
  /keyring|gog_keyring_password|password|oauth|unauthorized|invalid_grant/i;

const allowedProgramEnvKeys: readonly string[] =
  "HOME PATH XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME GOG_HOME GOG_KEYRING_BACKEND GOG_KEYRING_PASSWORD TZ LC_ALL LANG".split(
    " ",
  );

const providerLaunchCodes: ReadonlySet<string> = new Set(
  "ENOENT EACCES EPERM EISDIR ENOTDIR ENOEXEC ELOOP".split(" "),
);

const exitCodeMap: ReadonlyMap<number, MailRefusalCode> = new Map([
  [2, "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"],
  [5, "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"],
  [10, "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"],
  [4, "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"],
  [6, "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"],
  ...[7, 8, 11, 130].map((c): readonly [number, MailRefusalCode] => [
    c,
    "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
  ]),
]);

export function buildMailProgramEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const entries = new Map(Object.entries(environment));
  const filtered: Record<string, string> = {};
  for (const key of allowedProgramEnvKeys) {
    const value = entries.get(key);
    if (typeof value === "string") filtered[key] = value;
  }
  return filtered;
}

export const readProgramJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
};

export function readProgramRefusalText(result: ProgramResult): string {
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  const parsed = readProgramJson(result.stdout);
  const msg = readRuleRecord(readRuleRecord(parsed, "error"), "message");
  const pieces = [
    ...(stderr.length > 0 ? [stderr] : []),
    ...(typeof msg === "string" && msg.trim().length > 0 ? [msg.trim()] : []),
  ];
  return pieces.length > 0 ? pieces.join("; ") : stdout;
}

export function checkProgramOutput(result: ProgramResult): boolean {
  const details = programDetails(result);
  return !(
    !result.terminationConfirmed ||
    result.outputTruncated ||
    details?.timedOut === true ||
    details?.stdoutTruncated === true ||
    details?.stderrTruncated === true
  );
}

export const buildMailRefusal = (
  causeCode: MailRefusalCode,
  reason: string,
): MailRefusal => ({
  ok: false,
  causeCode,
  reason,
});

export function buildProgramCauseRefusal(code: string): MailRefusal {
  const reason = `Failed to launch gog executable (${code}).`;
  return buildMailRefusal(
    providerLaunchCodes.has(code)
      ? "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"
      : "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
    reason,
  );
}

export function buildProgramRefusal(result: ProgramResult): MailRefusal {
  const detail = readProgramRefusalText(result);
  const code = result.exitCode;
  if (code === 1)
    return buildMailRefusal(
      credentialErrorPattern.test(detail)
        ? "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"
        : "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      detail || "gog exited with code 1.",
    );
  const mapped = code === null ? undefined : exitCodeMap.get(code);
  return buildMailRefusal(
    mapped ?? "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
    detail || `gog failed with exit code ${String(code)}.`,
  );
}

export const checkProgramArg = (value: string): boolean =>
  value.length > 0 &&
  !value.startsWith("-") &&
  !controlCharacterPattern.test(value);

export function checkMailProgramJson(parsed: unknown): string | null {
  const status = readRuleRecord(parsed, "status");
  if (status !== "ok")
    return `gog auth doctor reported status ${String(status)}.`;
  const checks = readRuleRecord(parsed, "checks");
  if (!Array.isArray(checks))
    return "gog auth doctor response is missing a checks array.";
  for (const entry of checks) {
    const entryStatus = readRuleRecord(entry, "status");
    if (typeof entryStatus !== "string")
      return "gog auth doctor reported a malformed check entry.";
    if (entryStatus === "error")
      return "gog auth doctor reported a failing check.";
  }
  return null;
}
