import { join } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type {
  AttachmentAdapter,
  AttachmentDownloadOutcome,
} from "./attachment-adapter.ts";
import {
  checkAttachmentFolder,
  checkAttachmentPath,
} from "./attachment-path.ts";
import { feedWindowOptions, readFeedWindowItems } from "./feed-commands.ts";
import type { CliCommandLabel } from "./cli-start.ts";
import type { PortalAdapter } from "./portal-adapter.ts";
import type { FeedAttachment, FeedItem } from "./portal-feed.ts";
import {
  buildPortalDownloadRules,
  formatPortalRefusalText,
  noActionRequest,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
  portalStateRefusal,
  portalStateRequest,
} from "./portal-refusal.ts";
import type { PortalConfig, RedactedSession, RuleCheck } from "./rules.ts";
import { AttachmentId, DownloadPath } from "./rules.ts";
import type { SessionAdapter } from "./session-adapter.ts";

type FeedDownloadSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly portal: PortalAdapter;
  readonly attachments: AttachmentAdapter;
  readonly state: ReturnType<typeof stateAddon>;
  readonly maxFeedPages?: number;
};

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

type BatchDownloadSummary = {
  readonly items: readonly FeedItemDownloadResult[];
  readonly downloadedCount: number;
  readonly alreadyPresentCount: number;
  readonly failed: readonly FailedAttachmentSummary[];
};

const identity = "compass.feed.download";
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;

const windowInvalidRepairText =
  "Pass ISO-8601 timestamps with timezone offset or Z (for example 2026-12-01T00:00:00Z) with --since strictly earlier than --until.";
const pathRefusedRepairText =
  "Pass a valid non-symlink output directory to --out-dir.";
const unavailableRepairText =
  "Retry compass feed download once the Portal is reachable.";
const heldRepairText =
  "Wait for the active Portal operation to finish, then run compass feed download again.";
const stateUnavailableRepairText =
  "Check the local state folder permissions and disk space, then retry.";
const partialDownloadRepairText =
  "Inspect the failed Attachment IDs and retry compass feed download; already downloaded files will be skipped as already-present.";

function mapFailureState(
  outcome: Exclude<
    AttachmentDownloadOutcome,
    { readonly kind: "downloaded" | "already-present" }
  >,
  config: PortalConfig,
): { readonly cause: string; readonly reason: string } {
  if (outcome.kind === "path-refused")
    return { cause: "DOMAIN_COMPASS_PATH_REFUSED", reason: outcome.reason };
  if (outcome.kind === "expired") {
    return {
      cause:
        config.kind === "browser-cookie-only"
          ? "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT"
          : "DOMAIN_COMPASS_SESSION_EXPIRED",
      reason: `Stored Session for ${config.portalOrigin.value} is expired.`,
    };
  }
  return {
    cause: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
    reason: outcome.reason,
  };
}

function inspectBatchAllPresent(
  items: readonly FeedItem[],
  outputFolder: string,
): BatchDownloadSummary | null {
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

async function runSequentialBatch(input: {
  readonly items: readonly FeedItem[];
  readonly outputFolder: string;
  readonly config: PortalConfig;
  readonly session: RedactedSession;
  readonly attachments: AttachmentAdapter;
  readonly signal: AbortSignal;
}): Promise<BatchDownloadSummary> {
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

function formatPartialFailureMessage(batch: BatchDownloadSummary): string {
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
    `Feed download partially failed (${String(batch.downloadedCount)} downloaded, ${String(batch.alreadyPresentCount)} already-present, ${String(batch.failed.length)} failed). Failed attachment IDs: ${ids}. Details: ${details}`,
    partialDownloadRepairText,
  );
}

export function buildFeedDownloadCommand(setup: FeedDownloadSetup) {
  return changing({
    identity,
    route: ["feed", "download"],
    group: "Feed" satisfies CliCommandLabel,
    summary:
      "Download all Attachments for matched Feed items sequentially and idempotently.",
    input: {
      ...noActionRequest,
      options: [
        {
          name: "--out-dir",
          aliases: [],
          summary:
            "Destination root directory; writes <out-dir>/<feedItemId>/<attachmentId>-<safe-name>.",
          required: true,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 2048,
            choices: null,
            pattern: null,
          },
        },
        ...feedWindowOptions,
      ],
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["attachment.write"],
    ifNoResult: setup.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_COMPASS_HELD",
    unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: completed,
        trigger:
          "Matched Feed items were read and all Attachments were downloaded or confirmed already present.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.feed.download:completed",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
        trigger:
          "The --since or --until timestamp is invalid, or --since is not strictly earlier than --until.",
        repairAction: windowInvalidRepairText,
        guidance: {
          next: { kind: "instruction", text: windowInvalidRepairText },
        },
        independentObservable: "compass.feed.download:window-invalid",
      }),
      ...buildPortalDownloadRules({
        identity,
        pathRefusedTrigger:
          "The --out-dir path is invalid, a symlink, or not a directory.",
        pathRefusedRepair: pathRefusedRepairText,
        unavailableRepair: unavailableRepairText,
        heldRepair: heldRepairText,
        partialTrigger:
          "One or more Attachments failed while remaining Attachments continued downloading.",
        partialReason: "One or more Feed Attachments failed to download.",
        partialRepair: partialDownloadRepairText,
      }),
    ],
    run: async (input, context) => {
      const folderCheck = checkAttachmentFolder(input["--out-dir"]);
      if (!folderCheck.ok) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
          },
          portalRefusalRecord(folderCheck.reason, pathRefusedRepairText),
        );
      }
      if (!setup.stateFolder.ok) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
          },
          portalRefusalRecord(
            setup.stateFolder.reason,
            stateUnavailableRepairText,
          ),
        );
      }
      const loaded = await readFeedWindowItems({
        setup,
        limit: input["--limit"],
        since: input["--since"],
        until: input["--until"],
        programs: context.programs,
        signal: context.signal,
        unavailableRepair: unavailableRepairText,
      });
      if (!loaded.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: loaded.causeCode },
          loaded.record,
        );
      }

      const summaryBox: { current: BatchDownloadSummary | null } = {
        current: null,
      };
      const outcome = await setup.state.transaction(
        context.state,
        portalStateRequest(
          identity,
          loaded.config.portalOrigin.value,
          folderCheck.value,
          {
            outDir: folderCheck.value,
            itemCount: String(loaded.items.length),
          },
        ),
        async (transaction) => {
          await transaction.record(
            "attachment.write",
            async () => {
              const allPresent = inspectBatchAllPresent(
                loaded.items,
                folderCheck.value,
              );
              summaryBox.current =
                allPresent ??
                (await runSequentialBatch({
                  items: loaded.items,
                  outputFolder: folderCheck.value,
                  config: loaded.config,
                  session: loaded.session,
                  attachments: setup.attachments,
                  signal: context.signal,
                }));
              return summaryBox.current;
            },
            (summary) => Promise.resolve(summary.failed.length === 0),
          );
        },
      );

      if (outcome.kind !== "ran") {
        const refused = portalStateRefusal(
          outcome.kind,
          "Feed attachments were not downloaded",
          heldRepairText,
        );
        return context.result(
          { commandIdentity: identity, causeCode: refused.causeCode },
          refused.record,
        );
      }

      const summary = summaryBox.current;
      if (summary === null) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
          },
          portalRefusalRecord(
            "Feed download did not produce a batch summary.",
            stateUnavailableRepairText,
          ),
        );
      }
      if (summary.failed.length > 0) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          },
          {
            message: formatPartialFailureMessage(summary),
            data: null,
            transaction: outcome.proof,
          },
        );
      }
      if (outcome.proof.transactionState !== "completed") {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          },
          {
            message: formatPortalRefusalText(
              "Feed download completion could not be confirmed on disk.",
              partialDownloadRepairText,
            ),
            data: null,
            transaction: outcome.proof,
          },
        );
      }
      return context.result(
        { commandIdentity: identity, causeCode: completed },
        {
          message: `Processed ${String(summary.items.length)} Feed items (${String(summary.downloadedCount)} downloaded, ${String(summary.alreadyPresentCount)} already-present).`,
          data: {
            portalOrigin: loaded.config.portalOrigin.value,
            outDir: folderCheck.value,
            window: {
              since: loaded.window.since,
              until: loaded.window.until,
            },
            limit: loaded.limit,
            count: summary.items.length,
            downloadedCount: summary.downloadedCount,
            alreadyPresentCount: summary.alreadyPresentCount,
            items: summary.items,
          },
          transaction: outcome.proof,
        },
      );
    },
  });
}
