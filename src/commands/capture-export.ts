import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { dirname } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  buildAttachmentFolder,
  readAttachmentState,
} from "../portal/attachment-path.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import { feedExportOptions, writeBatchOutput } from "../portal/feed-batch.ts";
import { feedIngestionDeclarations } from "../feed/rules.ts";
import { parseExportInputs } from "./feed-export-input.ts";
import { buildIngestionArchive } from "../archive/ingestion-archive.ts";
import { readCauseCode } from "../portal/rules.ts";
import { ContentFingerprint } from "../mail/rules.ts";
import {
  buildCaptureExportBatch,
  maxMailBatchItems,
} from "../mail/locator/rules.ts";
import {
  archiveRefusalText,
  buildArchiveStateRules,
  formatPortalRefusalText,
  noActionRequest,
  portalActionStep,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
  portalStateRefusal,
} from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

type CaptureExportSetup = {
  readonly stateFolder: RuleCheck<string>;
  readonly state: ReturnType<typeof stateAddon>;
  readonly maxBatchItems?: number;
};

const captureExportIdentity = "compass.capture.export";
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const preconditionUnmet =
  "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses;

const captureExportRepairs = {
  windowInvalid:
    "Pass ISO-8601 timestamps with timezone offset or Z with --since strictly earlier than --until and --lookback-days between 0 and 30.",
  windowTruncated:
    "Narrow the --since/--until window so fewer Captured items match, then retry.",
  subjectInvalid:
    "Pass either --record <id> or --party <pk1_64-hex-chars>, never both.",
  pathRefused:
    "Pass a valid non-symlink directory to --out-dir and a valid non-symlink file path to --batch-out.",
  batchInsideOutDir: "Pass a --batch-out file path outside --out-dir.",
  held: "Wait for the active Ingestion archive operation to finish, then run compass capture export again.",
  stateUnavailable:
    "Check the local state and Ingestion archive folder permissions and snapshot integrity, then retry.",
  batchParentUnwritable:
    "Make the --batch-out parent directory writable or choose another --batch-out path outside --out-dir, then retry.",
  partialUnknown:
    "Run compass pending and inspect --batch-out before retrying compass capture export.",
} as const;

const captureExportOptions = feedExportOptions.map((option) =>
  option.name === "--out-dir"
    ? {
        ...option,
        summary:
          "Unified Ingestion archive root directory containing staged standalone Captured items.",
      }
    : option,
);

function buildCaptureExportStations() {
  const identity = captureExportIdentity;
  return [
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: completed,
      trigger:
        "Standalone Captured items in the Window were validated and written atomically as a source compass-capture BatchV1 JSON file.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: `${identity}:completed`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      trigger:
        "The --out-dir or --batch-out path is invalid, a symlink, or --batch-out lies inside --out-dir.",
      repairAction: captureExportRepairs.pathRefused,
      guidance: {
        next: { kind: "instruction", text: captureExportRepairs.pathRefused },
      },
      independentObservable: `${identity}:path-refused`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      trigger:
        "The --since, --until, --lookback-days, or --store-epoch value is invalid, or --since is not strictly earlier than --until.",
      repairAction: captureExportRepairs.windowInvalid,
      guidance: {
        next: { kind: "instruction", text: captureExportRepairs.windowInvalid },
      },
      independentObservable: `${identity}:window-invalid`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: preconditionUnmet,
      trigger:
        "Neither --record nor --party was provided, or the subject value is invalid.",
      repairAction: captureExportRepairs.subjectInvalid,
      guidance: {
        next: {
          kind: "instruction",
          text: captureExportRepairs.subjectInvalid,
        },
      },
      independentObservable: `${identity}:subject-invalid`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
      trigger:
        "Matched Captured items exceeded the maximum BatchV1 item limit before writing --batch-out.",
      repairAction: captureExportRepairs.windowTruncated,
      guidance: {
        next: {
          kind: "instruction",
          text: captureExportRepairs.windowTruncated,
        },
      },
      independentObservable: `${identity}:window-truncated`,
    }),
    ...buildArchiveStateRules({
      identity,
      heldRepair: captureExportRepairs.held,
      stateUnavailableTrigger:
        "The local state journal, Ingestion archive capture snapshots, or batch output folder could not be read or prepared.",
      stateUnavailableReason:
        "The local state journal or Ingestion archive capture snapshots could not be read safely.",
      stateUnavailableRepair: captureExportRepairs.stateUnavailable,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      trigger:
        "Writing or confirming --batch-out failed, leaving batch output state unknown.",
      repairAction: captureExportRepairs.partialUnknown,
      guidance: {
        handoff: {
          owner: "human",
          reason:
            "Capture export failed while writing --batch-out; batch output state is unknown.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:partial-unknown`,
    }),
  ] as const;
}

async function checkBatchParentWritable(
  batchOut: string,
): Promise<RuleCheck<true>> {
  const parentDir = dirname(batchOut);
  const folderReady = buildAttachmentFolder(parentDir);
  if (!folderReady.ok) return folderReady;
  try {
    await access(parentDir, fsConstants.W_OK);
    return { ok: true, value: true };
  } catch (error) {
    return {
      ok: false,
      reason: `Batch output directory ${parentDir} is not writable (${readCauseCode(error)}).`,
    };
  }
}

type CaptureExportBox = {
  refusal: {
    readonly causeCode:
      | "DOMAIN_COMPASS_WINDOW_TRUNCATED"
      | "DOMAIN_COMPASS_STATE_UNAVAILABLE";
    readonly reason: string;
    readonly repair?: string;
  } | null;
  writeFailureReason: string | null;
  exportedCount: number;
};

export function buildCaptureExportCommand(setup: CaptureExportSetup) {
  return changing({
    identity: captureExportIdentity,
    route: ["capture", "export"],
    group: "Capture" satisfies CliHelpGroup,
    summary:
      "Export standalone Captured items from the Ingestion archive to an agent-wiki-core BatchV1 JSON file.",
    input: {
      ...noActionRequest,
      options: [...captureExportOptions],
      constraints: [{ kind: "exclusive", members: ["--record", "--party"] }],
    },
    capabilities: {},
    effectClass: "external",
    effects: ["batch.write"],
    ifNoResult: setup.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_COMPASS_HELD",
    unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
    stations: buildCaptureExportStations(),
    run: async (input, context) => {
      const parsed = parseExportInputs(
        input,
        setup.stateFolder,
        captureExportRepairs,
      );
      if (!parsed.ok) {
        return context.result(
          {
            commandIdentity: captureExportIdentity,
            causeCode: parsed.causeCode,
          },
          parsed.record,
        );
      }

      const archive = buildIngestionArchive({ outDir: parsed.outDir });
      const itemLimit = setup.maxBatchItems ?? maxMailBatchItems;
      const box: CaptureExportBox = {
        refusal: null,
        writeFailureReason: null,
        exportedCount: 0,
      };

      const outcome = await setup.state.transaction(
        context.state,
        {
          command: captureExportIdentity,
          scope: {
            resources: [{ resource: "ingestion-archive", path: parsed.outDir }],
          },
          facts: {
            outDir: parsed.outDir,
            batchOut: parsed.batchOut,
          },
          supersedeUnresolved: true,
        },
        async (transaction) => {
          const captured = await archive.listCapturedItemsInWindow({
            effectiveSinceMs: parsed.window.effectiveSince.epochMs,
            untilMs: parsed.window.until.epochMs,
          });
          if (!captured.ok) {
            box.refusal = {
              causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
              reason: captured.reason,
            };
            return;
          }
          const batchInputs = [];
          for (const entry of captured.value) {
            const fingerprint = ContentFingerprint.parse(entry.fingerprint);
            if (!fingerprint.ok) {
              box.refusal = {
                causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
                reason: fingerprint.reason,
              };
              return;
            }
            batchInputs.push({
              fingerprint: fingerprint.value,
              occurred: entry.occurred,
            });
          }
          const built = buildCaptureExportBatch({
            items: batchInputs,
            window: parsed.window,
            subject: parsed.subject,
            maxItems: itemLimit,
            declarations: feedIngestionDeclarations,
            ...(parsed.storeEpoch === undefined
              ? {}
              : { storeEpoch: parsed.storeEpoch }),
          });
          if (!built.ok) {
            box.refusal = {
              causeCode: built.truncated
                ? "DOMAIN_COMPASS_WINDOW_TRUNCATED"
                : "DOMAIN_COMPASS_STATE_UNAVAILABLE",
              reason: built.reason,
            };
            return;
          }
          const writable = await checkBatchParentWritable(parsed.batchOut);
          if (!writable.ok) {
            box.refusal = {
              causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
              reason: writable.reason,
              repair: captureExportRepairs.batchParentUnwritable,
            };
            return;
          }
          const written = await transaction.record(
            "batch.write",
            () => writeBatchOutput(parsed.batchOut, built.value),
            (result) =>
              Promise.resolve(
                result.ok && readAttachmentState(parsed.batchOut),
              ),
          );
          if (!written.ok) {
            box.writeFailureReason = written.reason;
            return;
          }
          box.exportedCount = built.value.items.length;
        },
      );

      if (outcome.kind !== "ran") {
        const refused = portalStateRefusal(
          outcome.kind,
          "Capture export was not written",
          captureExportRepairs.held,
          archiveRefusalText,
        );
        return context.result(
          {
            commandIdentity: captureExportIdentity,
            causeCode: refused.causeCode,
          },
          refused.record,
        );
      }

      if (box.refusal !== null) {
        const repair =
          box.refusal.repair ??
          (box.refusal.causeCode === "DOMAIN_COMPASS_WINDOW_TRUNCATED"
            ? captureExportRepairs.windowTruncated
            : captureExportRepairs.stateUnavailable);
        return context.result(
          {
            commandIdentity: captureExportIdentity,
            causeCode: box.refusal.causeCode,
          },
          portalRefusalRecord(box.refusal.reason, repair),
        );
      }

      if (
        box.writeFailureReason !== null ||
        outcome.proof.transactionState !== "completed"
      ) {
        return context.result(
          {
            commandIdentity: captureExportIdentity,
            causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          },
          {
            message: formatPortalRefusalText(
              box.writeFailureReason ??
                "Capture export completion could not be confirmed on disk.",
              captureExportRepairs.partialUnknown,
            ),
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      return context.result(
        { commandIdentity: captureExportIdentity, causeCode: completed },
        {
          message: `Exported ${String(box.exportedCount)} Captured items to ${parsed.batchOut}.`,
          data: {
            outDir: parsed.outDir,
            batchOut: parsed.batchOut,
            source: "compass-capture",
            window: {
              since: parsed.window.since.value,
              effectiveSince: parsed.window.effectiveSince.value,
              until: parsed.window.until.value,
              lookbackDays: parsed.window.lookbackDays.value,
            },
            exportedCount: box.exportedCount,
          },
          transaction: outcome.proof,
        },
      );
    },
  });
}
