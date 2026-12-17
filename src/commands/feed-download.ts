import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { AttachmentAdapter } from "../portal/attachment-adapter.ts";
import { checkAttachmentFolder } from "../portal/attachment-path.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import type { FeedDownloadBatch } from "../portal/feed-batch.ts";
import {
  checkFeedDownloadState,
  formatFeedDownloadRefusal,
  readFeedDownloadOutcome,
  runFeedDownloadBatch,
} from "../portal/feed-batch.ts";
import { feedWindowOptions, readFeedWindowItems } from "./feed-commands.ts";
import type { PortalAdapter } from "../portal/adapter.ts";
import {
  buildPortalDownloadRules,
  formatPortalRefusalText,
  noActionRequest,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
  portalStateRequest,
} from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";
import type { SessionAdapter } from "../session/rules.ts";

type FeedDownloadSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly portal: PortalAdapter;
  readonly attachments: AttachmentAdapter;
  readonly state: ReturnType<typeof stateAddon>;
  readonly maxFeedPages?: number;
};

const identity = "compass.feed.download";
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;

const windowInvalidRepairText =
  "Pass ISO-8601 timestamps with timezone offset or Z (for example 2026-12-01T00:00:00Z) with --since strictly earlier than --until.";
const windowTruncatedRepairText =
  "Narrow the --since/--until window so fewer pages match, then retry.";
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

export function buildFeedDownloadCommand(setup: FeedDownloadSetup) {
  return changing({
    identity,
    route: ["feed", "download"],
    group: "Feed" satisfies CliHelpGroup,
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
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
        trigger:
          "Portal feed paging hit the maximum page limit before completing the requested window.",
        repairAction: windowTruncatedRepairText,
        guidance: {
          next: { kind: "instruction", text: windowTruncatedRepairText },
        },
        independentObservable: "compass.feed.download:window-truncated",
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

      const summaryBox: { current: FeedDownloadBatch | null } = {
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
              const allPresent = checkFeedDownloadState(
                loaded.items,
                folderCheck.value,
              );
              summaryBox.current =
                allPresent ??
                (await runFeedDownloadBatch({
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

      const resolved = readFeedDownloadOutcome({
        outcome,
        summary: summaryBox.current,
        notRanSubject: "Feed attachments were not downloaded",
        missingSummaryMessage: "Feed download did not produce a batch summary.",
        heldRepair: heldRepairText,
        stateUnavailableRepair: stateUnavailableRepairText,
      });
      if (!resolved.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: resolved.causeCode },
          resolved.record,
        );
      }
      const { summary, proof } = resolved;
      if (summary.failed.length > 0) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          },
          {
            message: formatFeedDownloadRefusal(
              summary,
              "Feed download",
              partialDownloadRepairText,
            ),
            data: null,
            transaction: proof,
          },
        );
      }
      if (proof.transactionState !== "completed") {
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
            transaction: proof,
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
          transaction: proof,
        },
      );
    },
  });
}
