import type {
  ParsedPath,
  ProgramResult,
  ProgramsCapability,
} from "agent-cli-kernel";
import type {
  MailAttachmentPayload,
  MailMessage,
  MailMessageRefusal,
  MailRefusal,
  MailSource,
} from "./attachment.ts";
import {
  downloadStagedAttachment,
  writeStagedAttachment,
} from "./attachment.ts";
import { readCauseCode, readRuleRecord } from "../portal/rules.ts";
import type { MailAddress, MailConfig, SchoolDomain } from "./rules.ts";
import { SourceMessageId } from "./rules.ts";
import { readMailDataBytes, readMailDataSize } from "./text.ts";
import { readProgramMailMessage } from "./message.ts";
import {
  buildMailProgramEnvironment,
  buildMailRefusal,
  buildProgramCauseRefusal,
  buildProgramRefusal,
  buildMailWindowText,
  checkMailProgramJson,
  checkProgramArg,
  checkProgramOutput,
  readProgramJson,
  readProgramRefusalText,
} from "./program-rules.ts";

const outputLimitBytes = 16 * 1024 * 1024;
const defaultTimeoutMilliseconds = 30_000;
const attachmentTimeoutMilliseconds = 60_000;
const shutdownMilliseconds = 1_000;
const paddingMilliseconds = 24 * 60 * 60 * 1_000;
const defaultMaxSearchPages = 100;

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

const transientFail = (reason: string): MailRefusal =>
  buildMailRefusal("TRANSIENT_COMPASS_MAIL_UNAVAILABLE", reason);
const providerFail = (reason: string): MailRefusal =>
  buildMailRefusal("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE", reason);

const baseGogArgs = (
  account: MailAddress,
  client: string | undefined,
  exactCommand: string,
): readonly string[] => [
  ...baseReadonlyFlags,
  exactCommand,
  "--account",
  account.value,
  ...(client === undefined ? [] : ["--client", client]),
];

function collectPageIds(
  rawMessages: readonly unknown[],
  seenIds: Set<string>,
  target: SourceMessageId[],
): { readonly ok: true } | MailRefusal {
  for (const entry of rawMessages) {
    const parsedId = SourceMessageId.parse(readRuleRecord(entry, "id"));
    if (!parsedId.ok)
      return transientFail(`gog search malformed id: ${parsedId.reason}`);
    if (!seenIds.has(parsedId.value.value)) {
      seenIds.add(parsedId.value.value);
      target.push(parsedId.value);
    }
  }
  return { ok: true };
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
  if (run.result.exitCode !== 0) return buildProgramRefusal(run.result);
  const parsed = readProgramJson(run.result.stdout);
  if (parsed === undefined)
    return transientFail("gog search returned invalid JSON.");
  const rawMessages = readRuleRecord(parsed, "messages");
  if (!Array.isArray(rawMessages))
    return transientFail("gog search returned JSON without messages array.");
  const rawToken = readRuleRecord(parsed, "nextPageToken");
  if (rawToken != null && typeof rawToken !== "string")
    return transientFail("gog search returned non-string nextPageToken.");
  const nextToken = typeof rawToken === "string" ? rawToken : "";
  if (nextToken.length > 0 && !checkProgramArg(nextToken))
    return transientFail("gog search returned unsafe nextPageToken.");
  return { ok: true, empty: false, rawMessages, nextToken };
}

type SearchOutcome =
  | { readonly ok: true; readonly ids: readonly SourceMessageId[] }
  | MailRefusal
  | {
      readonly ok: false;
      readonly causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED";
      readonly reason: string;
    };

function resolveNextCursor(
  nextToken: string,
  seenTokens: Set<string>,
  pageCount: number,
  maxPages: number,
):
  | { readonly ok: true; readonly cursor: string | null }
  | MailRefusal
  | {
      readonly ok: false;
      readonly causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED";
      readonly reason: string;
    } {
  if (nextToken.length === 0) return { ok: true, cursor: null };
  if (seenTokens.has(nextToken))
    return transientFail("gog gmail messages search repeated a page cursor.");
  seenTokens.add(nextToken);
  if (pageCount >= maxPages)
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
      reason: `Mail search exceeded the maximum page limit (${String(maxPages)} pages).`,
    };
  return { ok: true, cursor: nextToken };
}

async function searchPagedMessageIds(options: {
  readonly invoke: GogInvoke;
  readonly query: string;
  readonly maxPages: number;
  readonly signal: AbortSignal;
}): Promise<SearchOutcome> {
  const messageIds: SourceMessageId[] = [];
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  let cursor: string | undefined = undefined;
  let pageCount = 0;

  while (true) {
    if (options.signal.aborted)
      return transientFail("Mail window read was aborted.");
    const page = await fetchSearchPage(options.invoke, options.query, cursor);
    if (options.signal.aborted)
      return transientFail("Mail window read was aborted.");
    if (!page.ok) return page;
    if (page.empty) break;
    const collected = collectPageIds(page.rawMessages, seenIds, messageIds);
    if (!collected.ok) return collected;
    pageCount += 1;
    const next = resolveNextCursor(
      page.nextToken,
      seenTokens,
      pageCount,
      options.maxPages,
    );
    if (!next.ok) return next;
    if (next.cursor === null) break;
    cursor = next.cursor;
  }
  return { ok: true, ids: messageIds };
}

type SingleHydrateOutcome =
  | { readonly kind: "message"; readonly message: MailMessage }
  | { readonly kind: "failure"; readonly failure: MailMessageRefusal }
  | { readonly kind: "refusal"; readonly refusal: MailRefusal };

async function hydrateSingleMessage(
  invoke: GogInvoke,
  sourceMessageId: SourceMessageId,
  signal: AbortSignal,
): Promise<SingleHydrateOutcome> {
  const run = await invoke(
    "gmail.get",
    ["gmail", "get", sourceMessageId.value, "--format=full"],
    defaultTimeoutMilliseconds,
  );
  if (signal.aborted)
    return {
      kind: "refusal",
      refusal: transientFail("Mail window hydration was aborted."),
    };
  if (!run.ok) return { kind: "refusal", refusal: run };
  if (run.result.exitCode === 5)
    return {
      kind: "failure",
      failure: {
        sourceMessageId,
        reason: readProgramRefusalText(run.result) || "Message not found.",
        code: "GOG_NOT_FOUND",
      },
    };
  if (run.result.exitCode !== 0)
    return { kind: "refusal", refusal: buildProgramRefusal(run.result) };
  const hydrated = readProgramMailMessage(sourceMessageId, run.result.stdout);
  return hydrated.ok
    ? { kind: "message", message: hydrated.message }
    : {
        kind: "failure",
        failure: {
          sourceMessageId,
          reason: hydrated.reason,
          code: "GOG_PARSE_FAILED",
        },
      };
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
    const outcome = await hydrateSingleMessage(
      options.invoke,
      sourceMessageId,
      options.signal,
    );
    if (outcome.kind === "refusal") return outcome.refusal;
    if (outcome.kind === "failure") {
      failures.push(outcome.failure);
      continue;
    }
    const ms = outcome.message.internalDateMs.value;
    if (ms >= options.effectiveSinceMs && ms < options.untilMs)
      messages.push(outcome.message);
  }
  return { ok: true, messages, failures };
}

type SystemicRefusal = MailRefusal & { readonly failureKind: "systemic" };
const systemicFail = (f: MailRefusal): SystemicRefusal => ({
  ...f,
  failureKind: "systemic",
});
const providerDownloadFail = (reason: string): SystemicRefusal =>
  systemicFail(providerFail(reason));

export function buildProgramMailSource(options: {
  readonly provider: GogProviderConfig;
  readonly directSchoolDomains?: readonly SchoolDomain[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly programs: ProgramsCapability;
  readonly gogExecutable: ParsedPath | null;
  readonly maxSearchPages?: number;
}): MailSource {
  const maxPages = options.maxSearchPages ?? defaultMaxSearchPages;
  const directSchoolDomains = options.directSchoolDomains ?? [];
  const programEnv = buildMailProgramEnvironment(options.environment);

  const invoke: GogInvoke = async (
    exactCommand,
    subArgs,
    timeoutMilliseconds,
  ) => {
    if (options.gogExecutable === null)
      return providerFail("gog executable was not found on PATH.");
    if (
      options.provider.client !== undefined &&
      !checkProgramArg(options.provider.client)
    )
      return providerFail("Invalid gog provider.client argument.");
    const args = [
      ...baseGogArgs(
        options.provider.account,
        options.provider.client,
        exactCommand,
      ),
      ...subArgs,
    ];
    let result: ProgramResult;
    try {
      result = await options.programs.inspect({
        executable: options.gogExecutable,
        args,
        environment: programEnv,
        timeoutMilliseconds,
        outputLimitBytes,
        shutdownMilliseconds,
      });
    } catch (error) {
      return buildProgramCauseRefusal(readCauseCode(error));
    }
    if (!checkProgramOutput(result))
      return transientFail("gog process output was incomplete or timed out.");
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
      if (signal.aborted)
        return transientFail("Mail health check was aborted.");
      if (!run.ok) return run;
      if (run.result.exitCode !== 0) return buildProgramRefusal(run.result);
      const parsed = readProgramJson(run.result.stdout);
      if (parsed === undefined)
        return providerFail("gog auth doctor returned invalid JSON.");
      const doctorError = checkMailProgramJson(
        parsed,
        options.provider.account.value,
        options.provider.client,
      );
      if (doctorError !== null)
        return buildMailRefusal(
          "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
          doctorError,
        );
      return {
        ok: true,
        providerKind: "gog",
        detail: `gog account ${options.provider.account.value} is ready.`,
      };
    },

    async readWindow({ window, signal }) {
      const after = EpochSeconds.fromMsFloor(
        window.effectiveSinceMs.value - paddingMilliseconds,
      );
      const before = EpochSeconds.fromMsCeil(
        window.untilMs.value + paddingMilliseconds,
      );
      const query = buildMailWindowText(
        directSchoolDomains,
        after.toString(),
        before.toString(),
      );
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
      const payload: MailAttachmentPayload = target.payload;
      switch (payload.kind) {
        case "inline": {
          const decodedLength = readMailDataSize(payload.encodedData);
          if (decodedLength === null)
            return providerDownloadFail(
              "Inline attachment data is empty or malformed base64url. Repair: inspect the source message attachment payload.",
            );
          if (decodedLength > maxBytes.value)
            return providerDownloadFail(
              `Attachment size exceeds maxBytes (${String(maxBytes.value)}). Repair: raise maxBytes or skip this attachment.`,
            );
          const bytes = readMailDataBytes(payload.encodedData);
          if (bytes === null)
            return providerDownloadFail(
              "Inline attachment data is empty or malformed base64url. Repair: inspect the source message attachment payload.",
            );
          return await writeStagedAttachment({
            outputPath,
            bytes,
            maxBytes: maxBytes.value,
            signal,
          });
        }
        case "remote": {
          if (target.sizeBytes > maxBytes.value)
            return providerDownloadFail(
              `Attachment size exceeds maxBytes (${String(maxBytes.value)}). Repair: raise maxBytes or skip this attachment.`,
            );
          if (!checkProgramArg(payload.attachmentId))
            return providerDownloadFail(
              "Invalid attachmentId argument. Repair: pass a non-empty attachmentId without leading dashes or control characters.",
            );
          if (!checkProgramArg(outputPath))
            return providerDownloadFail(
              "Invalid outputPath argument. Repair: pass a non-empty outputPath without leading dashes or control characters.",
            );
          return await downloadStagedAttachment({
            outputPath,
            maxBytes: maxBytes.value,
            signal,
            fetchToPath: async (stagingPath) => {
              const run = await invoke(
                "gmail.attachment",
                [
                  "gmail",
                  "attachment",
                  target.sourceMessageId.value,
                  payload.attachmentId,
                  "--out",
                  stagingPath,
                ],
                attachmentTimeoutMilliseconds,
              );
              if (!run.ok) return systemicFail(run);
              if (run.result.exitCode === 5)
                return {
                  ...providerFail(
                    readProgramRefusalText(run.result) ||
                      "Attachment not found. Repair: refresh the message listing and retry.",
                  ),
                  failureKind: "per-message-not-found",
                };
              return run.result.exitCode === 0
                ? { ok: true }
                : systemicFail(buildProgramRefusal(run.result));
            },
          });
        }
        default: {
          const unhandled: never = payload;
          return unhandled;
        }
      }
    },
  };
}
