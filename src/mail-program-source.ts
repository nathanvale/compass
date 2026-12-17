import type {
  ParsedPath,
  ProgramResult,
  ProgramsCapability,
} from "agent-cli-kernel";
import { programDetails } from "agent-cli-kernel/addons/programs";
import type {
  MailRefusal,
  MailRefusalCode,
  MailMessage,
  MailMessageRefusal,
  MailSource,
} from "./mail-attachment.ts";
import {
  checkAttachmentOutputPath,
  readAttachmentContentFingerprint,
} from "./mail-attachment.ts";
import type { MailAddress, MailConfig } from "./mail-config.ts";
import { SourceMessageId } from "./mail-config.ts";
import { readProgramMailMessage } from "./mail-message.ts";
import { readRuleRecord } from "./rules.ts";

const outputLimitBytes = 16 * 1024 * 1024;
const defaultTimeoutMilliseconds = 30_000;
const attachmentTimeoutMilliseconds = 60_000;
const shutdownMilliseconds = 1_000;
const paddingMilliseconds = 24 * 60 * 60 * 1_000;
const defaultMaxSearchPages = 100;
const controlCharacterPattern = /\p{Cc}/u;
const credentialErrorPattern =
  /keyring|gog_keyring_password|password|oauth|unauthorized|invalid_grant/i;

const allowedProgramEnvKeys: readonly string[] =
  "HOME PATH XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME GOG_HOME GOG_KEYRING_BACKEND GOG_KEYRING_PASSWORD TZ LC_ALL LANG".split(
    " ",
  );
const baseReadonlyFlags =
  "--readonly --gmail-no-send --no-input --json --enable-commands-exact".split(
    " ",
  );
const searchFlags = "--ids-only --max 500 --timezone UTC".split(" ");

type GogProviderConfig = Extract<
  MailConfig["provider"],
  { readonly kind: "gog" }
>;

type GogInvoke = (
  exactCommand: string,
  subArgs: readonly string[],
  timeoutMilliseconds: number,
) => Promise<
  { readonly ok: true; readonly result: ProgramResult } | MailRefusal
>;

const exitCodeMap: ReadonlyMap<number, MailRefusalCode> = new Map([
  [2, "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"],
  [5, "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"],
  [10, "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"],
  [4, "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"],
  [6, "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"],
  [7, "TRANSIENT_COMPASS_MAIL_UNAVAILABLE"],
  [8, "TRANSIENT_COMPASS_MAIL_UNAVAILABLE"],
  [11, "TRANSIENT_COMPASS_MAIL_UNAVAILABLE"],
  [130, "TRANSIENT_COMPASS_MAIL_UNAVAILABLE"],
]);

class EpochSeconds {
  readonly #seconds: number;
  private constructor(seconds: number) {
    this.#seconds = seconds;
  }
  static readonly fromMsFloor = (ms: number): EpochSeconds =>
    new EpochSeconds(Math.max(0, Math.floor(ms / 1_000)));
  static readonly fromMsCeil = (ms: number): EpochSeconds =>
    new EpochSeconds(Math.max(0, Math.ceil(ms / 1_000)));
  readonly toString = (): string => String(this.#seconds);
}

type SearchPageResult =
  | { readonly ok: true; readonly empty: true }
  | {
      readonly ok: true;
      readonly empty: false;
      readonly rawMessages: readonly unknown[];
      readonly nextToken: string;
    }
  | MailRefusal;

type HydrateResult =
  | {
      readonly ok: true;
      readonly messages: readonly MailMessage[];
      readonly failures: readonly MailMessageRefusal[];
    }
  | MailRefusal;

function buildAllowedEnvironment(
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

function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function extractGogErrorText(result: ProgramResult): string {
  const pieces: string[] = [];
  if (result.stderr.trim().length > 0) pieces.push(result.stderr.trim());
  const parsed = parseJsonOrUndefined(result.stdout);
  const message = readRuleRecord(readRuleRecord(parsed, "error"), "message");
  if (typeof message === "string" && message.trim().length > 0)
    pieces.push(message.trim());
  else if (result.stdout.trim().length > 0 && pieces.length === 0)
    pieces.push(result.stdout.trim());
  return pieces.join("; ");
}

function isProgramOutputIncomplete(result: ProgramResult): boolean {
  const details = programDetails(result);
  return (
    !result.terminationConfirmed ||
    result.outputTruncated ||
    details?.timedOut === true ||
    details?.stdoutTruncated === true ||
    details?.stderrTruncated === true
  );
}

const failGog = (causeCode: MailRefusalCode, reason: string): MailRefusal => ({
  ok: false,
  causeCode,
  reason,
});
const transientFail = (reason: string): MailRefusal =>
  failGog("TRANSIENT_COMPASS_MAIL_UNAVAILABLE", reason);
const providerFail = (reason: string): MailRefusal =>
  failGog("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE", reason);

function classifyGogExit(result: ProgramResult): MailRefusal {
  const detail = extractGogErrorText(result);
  const code = result.exitCode;
  if (code === 1) {
    return failGog(
      credentialErrorPattern.test(detail)
        ? "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"
        : "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      detail || "gog exited with code 1.",
    );
  }
  const mapped = code === null ? undefined : exitCodeMap.get(code);
  return failGog(
    mapped ?? "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
    detail || `gog failed with exit code ${String(code)}.`,
  );
}

function baseGogArgs(
  account: MailAddress,
  client: string | undefined,
  exactCommand: string,
): readonly string[] {
  const args = [...baseReadonlyFlags, exactCommand, "--account", account.value];
  return client === undefined ? args : [...args, "--client", client];
}

function collectPageIds(
  rawMessages: readonly unknown[],
  seenIds: Set<string>,
  target: SourceMessageId[],
): void {
  for (const entry of rawMessages) {
    const parsedId = SourceMessageId.parse(readRuleRecord(entry, "id"));
    if (parsedId.ok && !seenIds.has(parsedId.value.value)) {
      seenIds.add(parsedId.value.value);
      target.push(parsedId.value);
    }
  }
}

async function fetchSearchPage(
  invoke: GogInvoke,
  query: string,
  cursor: string | undefined,
): Promise<SearchPageResult> {
  const args = ["gmail", "messages", "search", query, ...searchFlags];
  const run = await invoke(
    "gmail.messages.search",
    cursor === undefined ? args : [...args, "--page", cursor],
    defaultTimeoutMilliseconds,
  );
  if (!run.ok) return run;
  if (run.result.exitCode === 3) return { ok: true, empty: true };
  if (run.result.exitCode !== 0) return classifyGogExit(run.result);
  const parsed = parseJsonOrUndefined(run.result.stdout);
  if (parsed === undefined)
    return transientFail("gog gmail messages search returned invalid JSON.");
  const rawMessages = readRuleRecord(parsed, "messages");
  if (!Array.isArray(rawMessages))
    return transientFail(
      "gog gmail messages search returned JSON without messages array.",
    );
  const rawToken = readRuleRecord(parsed, "nextPageToken");
  const nextToken = typeof rawToken === "string" ? rawToken : "";
  if (nextToken.length > 0 && !isSafeNonDashArg(nextToken))
    return transientFail(
      "gog gmail messages search returned unsafe nextPageToken.",
    );
  return { ok: true, empty: false, rawMessages, nextToken };
}

async function searchPagedMessageIds(options: {
  readonly invoke: GogInvoke;
  readonly query: string;
  readonly maxPages: number;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly ids: readonly SourceMessageId[] }
  | MailRefusal
  | {
      readonly ok: false;
      readonly causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED";
      readonly reason: string;
    }
> {
  const messageIds: SourceMessageId[] = [];
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  let cursor: string | undefined = undefined;
  let pageCount = 0;

  while (true) {
    if (options.signal.aborted)
      return transientFail("Mail window read was aborted.");
    const page = await fetchSearchPage(options.invoke, options.query, cursor);
    if (!page.ok) return page;
    if (page.empty) break;
    collectPageIds(page.rawMessages, seenIds, messageIds);
    if (page.nextToken.length === 0) break;
    if (seenTokens.has(page.nextToken))
      return transientFail("gog gmail messages search repeated a page cursor.");
    seenTokens.add(page.nextToken);
    pageCount += 1;
    if (pageCount >= options.maxPages) {
      return {
        ok: false,
        causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
        reason: `Mail search exceeded the maximum page limit (${String(options.maxPages)} pages).`,
      };
    }
    cursor = page.nextToken;
  }
  return { ok: true, ids: messageIds };
}

async function hydrateMessages(options: {
  readonly invoke: GogInvoke;
  readonly ids: readonly SourceMessageId[];
  readonly effectiveSinceMs: number;
  readonly untilMs: number;
  readonly signal: AbortSignal;
}): Promise<HydrateResult> {
  const messages: MailMessage[] = [];
  const failures: MailMessageRefusal[] = [];

  for (const sourceMessageId of options.ids) {
    if (options.signal.aborted)
      return transientFail("Mail window hydration was aborted.");
    const run = await options.invoke(
      "gmail.get",
      ["gmail", "get", sourceMessageId.value, "--format=full"],
      defaultTimeoutMilliseconds,
    );
    if (!run.ok) return run;
    if (run.result.exitCode === 5) {
      failures.push({
        sourceMessageId,
        reason:
          extractGogErrorText(run.result) ||
          "Message was not found during hydration (gog exit 5).",
        code: "GOG_NOT_FOUND",
      });
      continue;
    }
    if (run.result.exitCode !== 0) return classifyGogExit(run.result);
    const hydrated = readProgramMailMessage(sourceMessageId, run.result.stdout);
    if (!hydrated.ok) {
      failures.push({
        sourceMessageId,
        reason: hydrated.reason,
        code: "GOG_PARSE_FAILED",
      });
      continue;
    }
    const ms = hydrated.message.internalDateMs.value;
    if (ms >= options.effectiveSinceMs && ms < options.untilMs)
      messages.push(hydrated.message);
  }
  return { ok: true, messages, failures };
}

const isSafeNonDashArg = (value: string): boolean =>
  value.length > 0 &&
  !value.startsWith("-") &&
  !controlCharacterPattern.test(value);

const systemicFail = (
  failure: MailRefusal,
): MailRefusal & { readonly failureKind: "systemic" } => ({
  ...failure,
  failureKind: "systemic",
});

const providerDownloadFail = (
  reason: string,
): MailRefusal & { readonly failureKind: "systemic" } =>
  systemicFail(providerFail(reason));

function hasAuthDoctorError(parsed: unknown): string | null {
  const status = readRuleRecord(parsed, "status");
  if (status !== "ok")
    return `gog auth doctor reported status ${String(status)}.`;
  const checks = readRuleRecord(parsed, "checks");
  return Array.isArray(checks) &&
    checks.some((entry) => readRuleRecord(entry, "status") === "error")
    ? "gog auth doctor reported a failing check."
    : null;
}

export function buildProgramMailSource(options: {
  readonly provider: GogProviderConfig;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly programs: ProgramsCapability;
  readonly gogExecutable: ParsedPath | null;
  readonly maxSearchPages?: number;
}): MailSource {
  const maxPages = options.maxSearchPages ?? defaultMaxSearchPages;
  const programEnv = buildAllowedEnvironment(options.environment);

  const invoke: GogInvoke = async (
    exactCommand,
    subArgs,
    timeoutMilliseconds,
  ) => {
    if (options.gogExecutable === null)
      return providerFail("gog executable was not found on PATH.");
    if (
      options.provider.client !== undefined &&
      !isSafeNonDashArg(options.provider.client)
    )
      return providerFail("Invalid gog provider.client argument.");
    const result = await options.programs.inspect({
      executable: options.gogExecutable,
      args: [
        ...baseGogArgs(
          options.provider.account,
          options.provider.client,
          exactCommand,
        ),
        ...subArgs,
      ],
      environment: programEnv,
      timeoutMilliseconds,
      outputLimitBytes,
      shutdownMilliseconds,
    });
    if (isProgramOutputIncomplete(result))
      return transientFail(
        "gog process output was truncated, timed out, or did not terminate cleanly.",
      );
    return { ok: true, result };
  };

  return {
    async checkHealth({ signal }) {
      if (signal.aborted)
        return transientFail("Mail health check was aborted.");
      const run = await invoke(
        "auth.doctor",
        ["auth", "doctor", "--check"],
        defaultTimeoutMilliseconds,
      );
      if (!run.ok) return run;
      if (run.result.exitCode !== 0) return classifyGogExit(run.result);
      const parsed = parseJsonOrUndefined(run.result.stdout);
      if (parsed === undefined)
        return providerFail("gog auth doctor returned invalid JSON.");
      const doctorError = hasAuthDoctorError(parsed);
      if (doctorError !== null)
        return failGog("DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED", doctorError);
      return {
        ok: true,
        providerKind: "gog",
        detail: `gog account ${options.provider.account.value} is ready.`,
      };
    },

    async readWindow({ window, signal }) {
      const afterSeconds = EpochSeconds.fromMsFloor(
        window.effectiveSinceMs.value - paddingMilliseconds,
      );
      const beforeSeconds = EpochSeconds.fromMsCeil(
        window.untilMs.value + paddingMilliseconds,
      );
      const query = `after:${afterSeconds.toString()} before:${beforeSeconds.toString()}`;
      const searched = await searchPagedMessageIds({
        invoke,
        query,
        maxPages,
        signal,
      });
      if (!searched.ok) return searched;
      return await hydrateMessages({
        invoke,
        ids: searched.ids,
        effectiveSinceMs: window.effectiveSinceMs.value,
        untilMs: window.untilMs.value,
        signal,
      });
    },

    async downloadAttachment({ target, outputPath, maxBytes, signal }) {
      if (signal.aborted)
        return systemicFail(
          transientFail("Mail attachment download was aborted."),
        );
      if (target.sizeBytes > maxBytes.value)
        return providerDownloadFail(
          `Attachment size (${String(target.sizeBytes)} bytes) exceeds maxBytes (${String(maxBytes.value)}).`,
        );
      if (
        !isSafeNonDashArg(target.attachmentId) ||
        !isSafeNonDashArg(outputPath)
      )
        return providerDownloadFail("Invalid attachmentId or outputPath.");
      const safeOut = await checkAttachmentOutputPath(outputPath);
      if (!safeOut.ok) return providerDownloadFail(safeOut.reason);
      const args = [
        "gmail",
        "attachment",
        target.sourceMessageId.value,
        target.attachmentId,
        "--out",
        outputPath,
      ];
      const run = await invoke(
        "gmail.attachment",
        args,
        attachmentTimeoutMilliseconds,
      );
      if (!run.ok) return systemicFail(run);
      if (run.result.exitCode === 5)
        return {
          ...providerFail(
            extractGogErrorText(run.result) ||
              "Attachment was not found (gog exit 5).",
          ),
          failureKind: "per-message-not-found",
        };
      if (run.result.exitCode !== 0)
        return systemicFail(classifyGogExit(run.result));
      const verified = await readAttachmentContentFingerprint({
        outputPath,
        maxBytes: maxBytes.value,
        signal,
      });
      if (!verified.ok)
        return systemicFail(
          verified.kind === "aborted"
            ? transientFail(verified.reason)
            : providerFail(verified.reason),
        );
      return {
        ok: true,
        outputPath,
        bytes: verified.bytes,
        fingerprint: verified.fingerprint,
      };
    },
  };
}
