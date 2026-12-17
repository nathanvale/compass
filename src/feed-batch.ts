import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { TransactionProof } from "agent-cli-kernel";
import type { TransactionResult } from "agent-cli-kernel/addons/state";
import type { BatchV1 } from "agent-wiki-core/ingestion";
import type {
  AttachmentAdapter,
  AttachmentDownloadOutcome,
} from "./attachment-adapter.ts";
import {
  buildAttachmentFolder,
  checkAttachmentFolder,
  checkAttachmentPath,
} from "./attachment-path.ts";
import { readCauseCode } from "./mail-attachment.ts";
import type { FeedAttachment, FeedItem } from "./portal-feed.ts";
import {
  formatPortalRefusalText,
  portalRefusalRecord,
  portalStateRefusal,
} from "./portal-refusal.ts";
import type { PortalConfig, RedactedSession, RuleCheck } from "./rules.ts";
import { AttachmentId, DownloadPath } from "./rules.ts";

const controlCharacterPattern = /\p{Cc}/u;

type AttachmentDownloadState =
  | {
      readonly state: "downloaded";
      readonly outputPath: string;
      readonly sizeBytes: number;
    }
  | { readonly state: "already-present"; readonly outputPath: string }
  | {
      readonly state: "failed";
      readonly cause: string;
      readonly reason: string;
    };

type FeedAttachmentResult = FeedAttachment & {
  readonly download: AttachmentDownloadState;
};

type FeedItemDownloadResult = Omit<FeedItem, "attachments"> & {
  readonly attachments: readonly FeedAttachmentResult[];
};

type FailedAttachmentSummary = {
  readonly attachmentId: number;
  readonly cause: string;
  readonly reason: string;
};

export type FeedDownloadBatch = {
  readonly items: readonly FeedItemDownloadResult[];
  readonly downloadedCount: number;
  readonly alreadyPresentCount: number;
  readonly failed: readonly FailedAttachmentSummary[];
};

function mapFailureState(
  outcome: Exclude<
    AttachmentDownloadOutcome,
    { readonly kind: "downloaded" | "already-present" }
  >,
  config: PortalConfig,
): { readonly cause: string; readonly reason: string } {
  switch (outcome.kind) {
    case "path-refused":
      return { cause: "DOMAIN_COMPASS_PATH_REFUSED", reason: outcome.reason };
    case "challenged":
      return {
        cause: "DOMAIN_COMPASS_PORTAL_CHALLENGED",
        reason: `Portal ${config.portalOrigin.value} returned a Cloudflare anti-bot challenge.`,
      };
    case "expired":
      return {
        cause:
          config.kind === "browser-cookie-only"
            ? "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT"
            : "DOMAIN_COMPASS_SESSION_EXPIRED",
        reason: `Stored Session for ${config.portalOrigin.value} is expired.`,
      };
    case "unavailable":
      return {
        cause: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        reason: outcome.reason,
      };
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

export function checkFeedDownloadState(
  items: readonly FeedItem[],
  outputFolder: string,
): FeedDownloadBatch | null {
  const results: FeedItemDownloadResult[] = [];
  let alreadyPresentCount = 0;
  for (const item of items) {
    const itemFolder = join(outputFolder, String(item.feedItemId));
    const attachmentResults: FeedAttachmentResult[] = [];
    for (const attachment of item.attachments) {
      const idCheck = AttachmentId.parse(attachment.attachmentId);
      const pathCheck = DownloadPath.parse(attachment.path);
      if (!idCheck.ok || !pathCheck.ok) return null;
      const target = checkAttachmentPath(
        itemFolder,
        idCheck.value,
        pathCheck.value,
        attachment.name,
      );
      if (target.kind !== "already-present") return null;
      alreadyPresentCount += 1;
      attachmentResults.push({
        ...attachment,
        download: { state: "already-present", outputPath: target.outputPath },
      });
    }
    results.push({ ...item, attachments: attachmentResults });
  }
  return {
    items: results,
    downloadedCount: 0,
    alreadyPresentCount,
    failed: [],
  };
}

async function downloadOneFeedAttachment(input: {
  readonly attachment: FeedAttachment;
  readonly itemFolder: string;
  readonly config: PortalConfig;
  readonly session: RedactedSession;
  readonly attachments: AttachmentAdapter;
  readonly signal: AbortSignal;
}): Promise<AttachmentDownloadState> {
  if (input.signal.aborted) {
    return {
      state: "failed",
      cause: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      reason: "Attachment download was cancelled before completion.",
    };
  }
  const idCheck = AttachmentId.parse(input.attachment.attachmentId);
  if (!idCheck.ok)
    return {
      state: "failed",
      cause: "DOMAIN_COMPASS_PATH_REFUSED",
      reason: idCheck.reason,
    };
  const pathCheck = DownloadPath.parse(input.attachment.path);
  if (!pathCheck.ok)
    return {
      state: "failed",
      cause: "DOMAIN_COMPASS_PATH_REFUSED",
      reason: pathCheck.reason,
    };
  const outcome = await input.attachments.download({
    origin: input.config.portalOrigin,
    session: input.session,
    attachmentId: idCheck.value,
    downloadPath: pathCheck.value,
    outputFolder: input.itemFolder,
    name: input.attachment.name,
    signal: input.signal,
  });
  if (outcome.kind === "downloaded") {
    return {
      state: "downloaded",
      outputPath: outcome.outputPath,
      sizeBytes: outcome.sizeBytes,
    };
  }
  if (outcome.kind === "already-present") {
    return { state: "already-present", outputPath: outcome.outputPath };
  }
  const failure = mapFailureState(outcome, input.config);
  return { state: "failed", cause: failure.cause, reason: failure.reason };
}

export async function runFeedDownloadBatch(input: {
  readonly items: readonly FeedItem[];
  readonly outputFolder: string;
  readonly config: PortalConfig;
  readonly session: RedactedSession;
  readonly attachments: AttachmentAdapter;
  readonly signal: AbortSignal;
}): Promise<FeedDownloadBatch> {
  const results: FeedItemDownloadResult[] = [];
  const failed: FailedAttachmentSummary[] = [];
  let downloadedCount = 0;
  let alreadyPresentCount = 0;

  for (const item of input.items) {
    const itemFolder = join(input.outputFolder, String(item.feedItemId));
    const attachmentResults: FeedAttachmentResult[] = [];
    for (const attachment of item.attachments) {
      const download = await downloadOneFeedAttachment({
        attachment,
        itemFolder,
        config: input.config,
        session: input.session,
        attachments: input.attachments,
        signal: input.signal,
      });
      if (download.state === "downloaded") downloadedCount += 1;
      else if (download.state === "already-present") alreadyPresentCount += 1;
      else {
        failed.push({
          attachmentId: attachment.attachmentId,
          cause: download.cause,
          reason: download.reason,
        });
      }
      attachmentResults.push({ ...attachment, download });
    }
    results.push({ ...item, attachments: attachmentResults });
  }
  return { items: results, downloadedCount, alreadyPresentCount, failed };
}

export function formatFeedDownloadRefusal(
  batch: FeedDownloadBatch,
  label: string,
  repairText: string,
): string {
  const details = batch.failed
    .map(
      (entry) =>
        `${String(entry.attachmentId)} (${entry.cause}: ${entry.reason})`,
    )
    .join("; ");
  const ids = batch.failed
    .map((entry) => String(entry.attachmentId))
    .join(", ");
  return formatPortalRefusalText(
    `${label} partially failed (${String(batch.downloadedCount)} downloaded, ${String(batch.alreadyPresentCount)} already-present, ${String(batch.failed.length)} failed). Failed attachment IDs: ${ids}. Details: ${details}`,
    repairText,
  );
}

export function readFeedDownloadOutcome<Effect extends string>(input: {
  readonly outcome: TransactionResult<Effect>;
  readonly summary: FeedDownloadBatch | null;
  readonly notRanSubject: string;
  readonly missingSummaryMessage: string;
  readonly heldRepair: string;
  readonly stateUnavailableRepair: string;
}):
  | {
      readonly ok: true;
      readonly summary: FeedDownloadBatch;
      readonly proof: TransactionProof<Effect>;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_HELD"
        | "DOMAIN_COMPASS_UNRESOLVED"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE";
      readonly record: ReturnType<typeof portalRefusalRecord>;
    } {
  if (input.outcome.kind !== "ran") {
    const refused = portalStateRefusal(
      input.outcome.kind,
      input.notRanSubject,
      input.heldRepair,
    );
    return { ok: false, causeCode: refused.causeCode, record: refused.record };
  }
  if (input.summary === null) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      record: portalRefusalRecord(
        input.missingSummaryMessage,
        input.stateUnavailableRepair,
      ),
    };
  }
  return { ok: true, summary: input.summary, proof: input.outcome.proof };
}

export function checkBatchOutputPath(rawPath: string): RuleCheck<string> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || controlCharacterPattern.test(trimmed)) {
    return {
      ok: false,
      reason: "Batch output path must be a non-empty valid file path.",
    };
  }
  const resolved = resolve(trimmed);
  const parentCheck = checkAttachmentFolder(dirname(resolved));
  if (!parentCheck.ok) return parentCheck;
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(resolved, { throwIfNoEntry: false });
  } catch (error) {
    return {
      ok: false,
      reason: `Could not inspect batch output path ${resolved} (${readCauseCode(error)}).`,
    };
  }
  if (stat !== undefined) {
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: "Batch output path must not be a symlink." };
    }
    if (!stat.isFile()) {
      return {
        ok: false,
        reason: "Batch output path must be a regular file, not a directory.",
      };
    }
  }
  return { ok: true, value: resolved };
}

export async function writeBatchOutput(
  outputPath: string,
  batch: BatchV1,
): Promise<RuleCheck<string>> {
  const parent = dirname(outputPath);
  const folderReady = buildAttachmentFolder(parent);
  if (!folderReady.ok) return folderReady;
  const serialized = `${JSON.stringify(batch, null, 2)}\n`;
  const tempPath = join(
    parent,
    `.${basename(outputPath)}.tmp-${String(process.pid)}-${randomUUID()}`,
  );
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, outputPath);
    return { ok: true, value: outputPath };
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch((_error: unknown) => undefined);
    }
    await rm(tempPath, { force: true }).catch((_error: unknown) => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `Could not write batch file atomically: ${detail}`,
    };
  }
}

const stringSlot = (maxLength: number) =>
  ({
    kind: "string",
    minLength: 1,
    maxLength,
    choices: null,
    pattern: null,
  }) as const;

export const feedExportOptions = [
  {
    name: "--since",
    aliases: [],
    summary:
      "Inclusive ISO-8601 start timestamp for the export Window (with offset or Z).",
    required: true,
    repeatable: false,
    value: stringSlot(64),
  },
  {
    name: "--until",
    aliases: [],
    summary:
      "Exclusive ISO-8601 end timestamp for the export Window (with offset or Z).",
    required: true,
    repeatable: false,
    value: stringSlot(64),
  },
  {
    name: "--record",
    aliases: [],
    summary:
      "Target wiki record ID for exported items (mutually exclusive with --party).",
    required: false,
    repeatable: false,
    value: stringSlot(256),
  },
  {
    name: "--party",
    aliases: [],
    summary:
      "Target party key (pk1_<64 hex>) for exported items (mutually exclusive with --record).",
    required: false,
    repeatable: false,
    value: {
      kind: "string",
      minLength: 68,
      maxLength: 68,
      choices: null,
      pattern: "^pk1_[0-9a-f]{64}$",
    },
  },
  {
    name: "--lookback-days",
    aliases: [],
    summary:
      "Allowed-lateness lookback days subtracted from --since (0 to 30, default 7).",
    required: false,
    repeatable: false,
    value: { kind: "integer", minimum: 0, maximum: 30 },
  },
  {
    name: "--out-dir",
    aliases: [],
    summary:
      "Archive root directory for downloaded Attachments (<out-dir>/<feedItemId>/<attachmentId>-<safe-name>).",
    required: true,
    repeatable: false,
    value: stringSlot(2048),
  },
  {
    name: "--batch-out",
    aliases: [],
    summary:
      "Destination file path for the exported BatchV1 JSON document (atomically overwritten).",
    required: true,
    repeatable: false,
    value: stringSlot(2048),
  },
  {
    name: "--store-epoch",
    aliases: [],
    summary:
      "Optional non-negative integer store epoch stamped on the BatchV1 output.",
    required: false,
    repeatable: false,
    value: { kind: "integer", minimum: 0, maximum: 9007199254740991 },
  },
] as const;
