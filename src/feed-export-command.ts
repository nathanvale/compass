import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { AttachmentAdapter } from "./attachment-adapter.ts";
import {
  checkAttachmentFolder,
  readAttachmentState,
} from "./attachment-path.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import type { FeedDownloadBatch } from "./feed-batch.ts";
import {
  checkBatchOutputPath,
  checkFeedDownloadState,
  feedExportOptions,
  formatFeedDownloadRefusal,
  readFeedDownloadOutcome,
  runFeedDownloadBatch,
  writeBatchOutput,
} from "./feed-batch.ts";
import {
  ExportWindow,
  IsoTimestamp,
  LookbackDays,
  StoreEpoch,
  buildFeedExportBatch,
  feedIngestionDeclarations,
  parseExportSubject,
  parseSourceLocator,
} from "./feed-export.ts";
import type { PortalAdapter } from "./portal-adapter.ts";
import { readPortalSession } from "./portal-config.ts";
import { readFeedItems } from "./portal-feed.ts";
import {
  buildPortalDownloadRules,
  formatPortalRefusalText,
  noActionRequest,
  portalFeedReadRefusal,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
  portalStateRequest,
} from "./portal-refusal.ts";
import type { RuleCheck } from "./rules.ts";
import type { SessionAdapter } from "./session-adapter.ts";

type FeedExportSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly portal: PortalAdapter;
  readonly attachments: AttachmentAdapter;
  readonly state: ReturnType<typeof stateAddon>;
  readonly maxFeedPages?: number;
};

type RawExportInput = {
  readonly "--since": string;
  readonly "--until": string;
  readonly "--record"?: string | undefined;
  readonly "--party"?: string | undefined;
  readonly "--lookback-days"?: number | undefined;
  readonly "--out-dir": string;
  readonly "--batch-out": string;
  readonly "--store-epoch"?: number | undefined;
};

type ParsedExportInput =
  | {
      readonly ok: true;
      readonly outDir: string;
      readonly batchOut: string;
      readonly window: ExportWindow;
      readonly subject: Extract<
        ReturnType<typeof parseExportSubject>,
        { readonly ok: true }
      >["value"];
      readonly storeEpoch: StoreEpoch | undefined;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_PATH_REFUSED"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
        | "DOMAIN_COMPASS_WINDOW_INVALID"
        | "DOMAIN_PRECONDITION_UNMET";
      readonly record: ReturnType<typeof portalRefusalRecord>;
    };

const identity = "compass.feed.export";
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const preconditionUnmet =
  "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses;

const windowInvalidRepairText =
  "Pass ISO-8601 timestamps with timezone offset or Z (for example 2026-12-01T00:00:00Z) with --since strictly earlier than --until and --lookback-days between 0 and 30.";
const windowTruncatedRepairText =
  "Narrow the --since/--until window so fewer pages match, then retry.";
const subjectInvalidRepairText =
  "Pass either --record <id> or --party <pk1_64-hex-chars>, never both.";
const pathRefusedRepairText =
  "Pass a valid non-symlink directory to --out-dir and a valid non-symlink file path to --batch-out.";
const unavailableRepairText =
  "Retry compass feed export once the Portal is reachable.";
const heldRepairText =
  "Wait for the active Portal operation to finish, then run compass feed export again.";
const stateUnavailableRepairText =
  "Check the local state folder permissions and disk space, then retry.";
const partialDownloadRepairText =
  "Inspect the failed Attachment IDs and retry compass feed export; --batch-out was not written and already archived files will be skipped as already-present.";

function parseFeedExportInputs(
  input: RawExportInput,
  stateFolder: RuleCheck<string>,
): ParsedExportInput {
  const folderCheck = checkAttachmentFolder(input["--out-dir"]);
  if (!folderCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(folderCheck.reason, pathRefusedRepairText),
    };
  }
  const batchPathCheck = checkBatchOutputPath(input["--batch-out"]);
  if (!batchPathCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(batchPathCheck.reason, pathRefusedRepairText),
    };
  }
  if (!stateFolder.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      record: portalRefusalRecord(
        stateFolder.reason,
        stateUnavailableRepairText,
      ),
    };
  }
  const sinceCheck = IsoTimestamp.parse(input["--since"]);
  if (!sinceCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(sinceCheck.reason, windowInvalidRepairText),
    };
  }
  const untilCheck = IsoTimestamp.parse(input["--until"]);
  if (!untilCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(untilCheck.reason, windowInvalidRepairText),
    };
  }
  const lookbackCheck = LookbackDays.parse(
    input["--lookback-days"] ?? LookbackDays.defaultDays,
  );
  if (!lookbackCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(
        lookbackCheck.reason,
        windowInvalidRepairText,
      ),
    };
  }
  const windowCheck = ExportWindow.parse({
    since: sinceCheck.value.value,
    until: untilCheck.value.value,
    lookbackDays: lookbackCheck.value.value,
  });
  if (!windowCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(windowCheck.reason, windowInvalidRepairText),
    };
  }
  const subjectCheck = parseExportSubject({
    record: input["--record"],
    party: input["--party"],
  });
  if (!subjectCheck.ok) {
    return {
      ok: false,
      causeCode: preconditionUnmet,
      record: portalRefusalRecord(
        subjectCheck.reason,
        subjectInvalidRepairText,
      ),
    };
  }
  const storeEpochCheck =
    input["--store-epoch"] === undefined
      ? ({ ok: true, value: undefined } as const)
      : StoreEpoch.parse(input["--store-epoch"]);
  if (!storeEpochCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(
        storeEpochCheck.reason,
        windowInvalidRepairText,
      ),
    };
  }
  return {
    ok: true,
    outDir: folderCheck.value,
    batchOut: batchPathCheck.value,
    window: windowCheck.value,
    subject: subjectCheck.value,
    storeEpoch: storeEpochCheck.value,
  };
}

function buildPartialExportFailure(
  summary: FeedDownloadBatch,
  writeResult: RuleCheck<string> | null,
  transactionState: string,
): string | null {
  if (summary.failed.length > 0) {
    return formatFeedDownloadRefusal(
      summary,
      "Feed export",
      partialDownloadRepairText,
    );
  }
  if (
    writeResult === null ||
    !writeResult.ok ||
    transactionState !== "completed"
  ) {
    const reason =
      writeResult !== null && !writeResult.ok
        ? writeResult.reason
        : "Feed export completion could not be confirmed on disk.";
    return formatPortalRefusalText(reason, partialDownloadRepairText);
  }
  return null;
}

export function buildFeedExportCommand(setup: FeedExportSetup) {
  return changing({
    identity,
    route: ["feed", "export"],
    group: "Feed" satisfies CliHelpGroup,
    summary:
      "Export Feed items and archived Attachments as an agent-wiki-core BatchV1 JSON file.",
    input: {
      ...noActionRequest,
      options: [...feedExportOptions],
      constraints: [{ kind: "exclusive", members: ["--record", "--party"] }],
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["attachment.write", "batch.write"],
    ifNoResult: setup.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_COMPASS_HELD",
    unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: completed,
        trigger:
          "Feed items were paged, all linked Attachments were archived, and the BatchV1 JSON file was written atomically.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.feed.export:completed",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
        trigger:
          "The --since, --until, --lookback-days, or --store-epoch value is invalid, or --since is not strictly earlier than --until.",
        repairAction: windowInvalidRepairText,
        guidance: {
          next: { kind: "instruction", text: windowInvalidRepairText },
        },
        independentObservable: "compass.feed.export:window-invalid",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: preconditionUnmet,
        trigger:
          "Neither --record nor --party was provided, or the subject value is invalid.",
        repairAction: subjectInvalidRepairText,
        guidance: {
          next: { kind: "instruction", text: subjectInvalidRepairText },
        },
        independentObservable: "compass.feed.export:subject-invalid",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
        trigger:
          "Portal feed paging hit the maximum page limit before completing the requested window; --batch-out was not written.",
        repairAction: windowTruncatedRepairText,
        guidance: {
          next: { kind: "instruction", text: windowTruncatedRepairText },
        },
        independentObservable: "compass.feed.export:window-truncated",
      }),
      ...buildPortalDownloadRules({
        identity,
        pathRefusedTrigger:
          "The --out-dir or --batch-out path is invalid, a symlink, or has an invalid file type.",
        pathRefusedRepair: pathRefusedRepairText,
        unavailableRepair: unavailableRepairText,
        heldRepair: heldRepairText,
        partialTrigger:
          "One or more Attachments failed while archiving; --batch-out was not written.",
        partialReason: "One or more Feed Attachments failed to archive.",
        partialRepair: partialDownloadRepairText,
      }),
    ],
    run: async (input, context) => {
      const parsed = parseFeedExportInputs(input, setup.stateFolder);
      if (!parsed.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: parsed.causeCode },
          parsed.record,
        );
      }

      const loadedSession = await readPortalSession(setup, context.programs);
      if (!loadedSession.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: loadedSession.causeCode },
          loadedSession.record,
        );
      }

      const fetched = await readFeedItems({
        portal: setup.portal,
        origin: loadedSession.config.portalOrigin,
        session: loadedSession.session,
        window: parsed.window.toFeedWindow(),
        signal: context.signal,
        ...(setup.maxFeedPages === undefined
          ? {}
          : { maxPages: setup.maxFeedPages }),
      });
      if (fetched.kind !== "ok") {
        const refusal = portalFeedReadRefusal(
          fetched,
          loadedSession.config,
          unavailableRepairText,
        );
        return context.result(
          { commandIdentity: identity, causeCode: refusal.causeCode },
          refusal.record,
        );
      }

      const batchCheck = buildFeedExportBatch({
        items: fetched.items,
        window: parsed.window,
        subject: parsed.subject,
        declarations: feedIngestionDeclarations,
        ...(parsed.storeEpoch === undefined
          ? {}
          : { storeEpoch: parsed.storeEpoch }),
      });
      if (!batchCheck.ok) throw new Error(batchCheck.reason);
      for (const item of batchCheck.value.items) {
        const decoded = parseSourceLocator(item.locator);
        if (decoded.kind !== "feed" && decoded.kind !== "attachment") {
          throw new Error(`Invalid exported locator: ${item.locator}`);
        }
      }

      const summaryBox: { current: FeedDownloadBatch | null } = {
        current: null,
      };
      const writeBox: { current: RuleCheck<string> | null } = { current: null };
      const outcome = await setup.state.transaction(
        context.state,
        portalStateRequest(
          identity,
          loadedSession.config.portalOrigin.value,
          parsed.outDir,
          {
            outDir: parsed.outDir,
            batchOut: parsed.batchOut,
            itemCount: String(fetched.items.length),
          },
        ),
        async (transaction) => {
          await transaction.record(
            "attachment.write",
            async () => {
              summaryBox.current =
                checkFeedDownloadState(fetched.items, parsed.outDir) ??
                (await runFeedDownloadBatch({
                  items: fetched.items,
                  outputFolder: parsed.outDir,
                  config: loadedSession.config,
                  session: loadedSession.session,
                  attachments: setup.attachments,
                  signal: context.signal,
                }));
              return summaryBox.current;
            },
            (summary) => Promise.resolve(summary.failed.length === 0),
          );
          if (
            summaryBox.current === null ||
            summaryBox.current.failed.length > 0
          ) {
            return;
          }
          await transaction.record(
            "batch.write",
            async () => {
              writeBox.current = await writeBatchOutput(
                parsed.batchOut,
                batchCheck.value,
              );
              return writeBox.current;
            },
            (written) =>
              Promise.resolve(
                written.ok && readAttachmentState(parsed.batchOut),
              ),
          );
        },
      );

      const resolved = readFeedDownloadOutcome({
        outcome,
        summary: summaryBox.current,
        notRanSubject: "Feed export was not written",
        missingSummaryMessage:
          "Feed export did not produce an archive summary.",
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
      const failureMessage = buildPartialExportFailure(
        summary,
        writeBox.current,
        proof.transactionState,
      );
      if (failureMessage !== null) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          },
          {
            message: failureMessage,
            data: null,
            transaction: proof,
          },
        );
      }

      return context.result(
        { commandIdentity: identity, causeCode: completed },
        {
          message: `Exported ${String(batchCheck.value.items.length)} BatchV1 items from ${String(fetched.items.length)} Feed items (${String(summary.downloadedCount)} downloaded, ${String(summary.alreadyPresentCount)} already-present) to ${parsed.batchOut}.`,
          data: {
            portalOrigin: loadedSession.config.portalOrigin.value,
            outDir: parsed.outDir,
            batchOut: parsed.batchOut,
            window: {
              since: parsed.window.since.value,
              effectiveSince: parsed.window.effectiveSince.value,
              until: parsed.window.until.value,
              lookbackDays: parsed.window.lookbackDays.value,
            },
            feedItemCount: fetched.items.length,
            batchItemCount: batchCheck.value.items.length,
            downloadedCount: summary.downloadedCount,
            alreadyPresentCount: summary.alreadyPresentCount,
          },
          transaction: proof,
        },
      );
    },
  });
}
