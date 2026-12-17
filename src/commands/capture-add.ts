import type { commonCauses } from "agent-cli-kernel";
import { changing } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { checkAttachmentFolder } from "../portal/attachment-path.ts";
import {
  buildCaptureAddRules,
  captureAddCompleted,
  captureAddIdentity,
  captureAddOptions,
  captureAddRepairs,
} from "../capture/add-rules.ts";
import { maxCaptureBytes } from "../capture/rules.ts";
import { readCapturePayload } from "../capture/payload.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import type { IsoTimestamp } from "../feed/rules.ts";
import { buildIngestionArchive } from "../archive/ingestion-archive.ts";
import type { StageCaptureResult } from "../archive/ingestion-archive-capture.ts";
import { checkArchivePath } from "../archive/ingestion-archive-store.ts";
import type { PortalStubId } from "../mail/rules.ts";
import { ByteLimit } from "../mail/rules.ts";
import {
  archiveRefusalText,
  formatPortalRefusalText,
  noActionRequest,
  portalRefusalRecord,
  portalStateRefusal,
} from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

export type CaptureAddRequest =
  | { readonly kind: "resolve-stub"; readonly stubId: PortalStubId }
  | {
      readonly kind: "standalone";
      readonly title: string;
      readonly occurred: IsoTimestamp;
    };

type CaptureAddSetup = {
  readonly stateFolder: RuleCheck<string>;
  readonly clock: () => number;
  readonly state: ReturnType<typeof stateAddon>;
  readonly buildArchive?: typeof buildIngestionArchive;
  readonly parseRequest: (input: {
    readonly "--stub-id"?: string | undefined;
    readonly "--title"?: string | undefined;
    readonly "--occurred"?: string | undefined;
  }) => RuleCheck<CaptureAddRequest>;
};

const captureAddUnchanged =
  "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;

type ClassifiedStagedResult =
  | {
      readonly ok: true;
      readonly causeCode:
        | typeof captureAddCompleted
        | typeof captureAddUnchanged;
      readonly message: string;
      readonly data: Readonly<Record<string, string | number>>;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_CAPTURE_CONFLICT"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
        | "DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT"
        | "DOMAIN_COMPASS_PARTIAL_DOWNLOAD";
      readonly reason: string;
      readonly repair: string;
    };

function buildStagedSuccessData(
  staged: Extract<StageCaptureResult, { readonly ok: true }>["value"],
): Readonly<Record<string, string | number>> {
  return {
    status: staged.status,
    mode: staged.mode,
    locator: staged.locator,
    fingerprint: staged.fingerprint.value,
    contentType: staged.contentType,
    sizeBytes: staged.sizeBytes,
    title: staged.title,
    occurred: staged.occurred,
    ...(staged.stubId === undefined ? {} : { stubId: staged.stubId }),
    ...(staged.stubKind === undefined ? {} : { stubKind: staged.stubKind }),
  };
}

function classifyUnchangedResult(
  staged: StageCaptureResult | null,
  outDir: string,
  mode: CaptureAddRequest["kind"],
  failureReason: string,
): ClassifiedStagedResult {
  if (
    staged !== null &&
    staged.ok &&
    staged.value.status === "already-present"
  ) {
    return {
      ok: true,
      causeCode: captureAddUnchanged,
      message: `Capture payload is already staged (${staged.value.locator}) in ${outDir}.`,
      data: buildStagedSuccessData(staged.value),
    };
  }
  if (staged !== null && !staged.ok && staged.kind === "conflict") {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CAPTURE_CONFLICT",
      reason: staged.reason,
      repair:
        mode === "standalone"
          ? captureAddRepairs.standaloneConflict
          : captureAddRepairs.conflict,
    };
  }
  return {
    ok: false,
    causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    reason: failureReason,
    repair: captureAddRepairs.stateUnavailable,
  };
}

function classifyStagedResult(
  staged: StageCaptureResult | null,
  transactionState: string,
  outDir: string,
  mode: CaptureAddRequest["kind"],
): ClassifiedStagedResult {
  const failureReason =
    staged === null
      ? "Capture staging did not produce a result."
      : staged.ok
        ? "Capture staging completion could not be confirmed on disk."
        : staged.reason;

  if (transactionState === "partially-completed") {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT",
      reason: failureReason,
      repair: captureAddRepairs.partialUnknown,
    };
  }
  if (transactionState === "unknown") {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      reason: failureReason,
      repair: captureAddRepairs.partialUnknown,
    };
  }
  if (transactionState === "unchanged") {
    return classifyUnchangedResult(staged, outDir, mode, failureReason);
  }
  if (staged === null || !staged.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      reason: failureReason,
      repair: captureAddRepairs.partialUnknown,
    };
  }
  const summaryVerb =
    staged.value.status === "already-present"
      ? "Capture payload is already staged"
      : "Staged Capture payload";
  return {
    ok: true,
    causeCode: captureAddCompleted,
    message: `${summaryVerb} (${staged.value.locator}) in ${outDir}.`,
    data: buildStagedSuccessData(staged.value),
  };
}

export function buildCaptureAddCommand(setup: CaptureAddSetup) {
  const createArchive = setup.buildArchive ?? buildIngestionArchive;
  return changing({
    identity: captureAddIdentity,
    route: ["capture", "add"],
    group: "Capture" satisfies CliHelpGroup,
    summary:
      "Verify and stage a locally saved document into the Ingestion archive to resolve a Portal stub or record a standalone Captured item.",
    input: {
      ...noActionRequest,
      options: [...captureAddOptions],
    },
    capabilities: {},
    effectClass: "external",
    effects: ["archive.blob.write", "archive.commit"],
    ifNoResult: setup.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_COMPASS_HELD",
    unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
    stations: buildCaptureAddRules(),
    run: async (input, context) => {
      const request = setup.parseRequest(input);
      if (!request.ok) {
        return context.result(
          {
            commandIdentity: captureAddIdentity,
            causeCode: "DOMAIN_COMPASS_CAPTURE_REFUSED",
          },
          portalRefusalRecord(request.reason, captureAddRepairs.refused),
        );
      }

      const folderCheck = checkAttachmentFolder(input["--out-dir"]);
      if (!folderCheck.ok) {
        return context.result(
          {
            commandIdentity: captureAddIdentity,
            causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
          },
          portalRefusalRecord(folderCheck.reason, captureAddRepairs.path),
        );
      }

      if (!setup.stateFolder.ok) {
        return context.result(
          {
            commandIdentity: captureAddIdentity,
            causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
          },
          portalRefusalRecord(
            setup.stateFolder.reason,
            captureAddRepairs.stateUnavailable,
          ),
        );
      }

      const maxBytes = ByteLimit.parse(maxCaptureBytes);
      if (!maxBytes.ok) throw new Error(maxBytes.reason);

      const payloadCheck = await readCapturePayload({
        path: input["--file"],
        maxBytes: maxBytes.value,
        signal: context.signal,
      });
      if (!payloadCheck.ok) {
        return context.result(
          {
            commandIdentity: captureAddIdentity,
            causeCode: "DOMAIN_COMPASS_CAPTURE_REFUSED",
          },
          portalRefusalRecord(payloadCheck.reason, captureAddRepairs.refused),
        );
      }

      const archive = createArchive({ outDir: folderCheck.value });
      const recordedAt = new Date(setup.clock()).toISOString();
      const stageBox: { current: StageCaptureResult | null } = {
        current: null,
      };

      const targetKey =
        request.value.kind === "resolve-stub"
          ? `stub:${request.value.stubId.value}`
          : `standalone:${payloadCheck.value.fingerprint.value}`;

      const outcome = await setup.state.transaction(
        context.state,
        {
          command: captureAddIdentity,
          scope: {
            resources: [
              { resource: "ingestion-archive", path: folderCheck.value },
              {
                resource: "capture-target",
                path: `${folderCheck.value}:${targetKey}`,
              },
            ],
          },
          facts: {
            outDir: folderCheck.value,
            mode: request.value.kind,
            fingerprint: payloadCheck.value.fingerprint.value,
          },
          supersedeUnresolved: true,
        },
        async (transaction) => {
          const staged = await archive.stageCapture(
            request.value.kind === "resolve-stub"
              ? {
                  kind: "resolve-stub",
                  stubId: request.value.stubId,
                  payload: payloadCheck.value,
                  recordedAt,
                }
              : {
                  kind: "standalone",
                  title: request.value.title,
                  occurred: request.value.occurred,
                  payload: payloadCheck.value,
                  recordedAt,
                },
            {
              writeBlob: (operation) =>
                transaction.record("archive.blob.write", operation, (result) =>
                  result.ok
                    ? checkArchivePath(result.value.blobPath)
                    : Promise.resolve(false),
                ),
              skipBlob: (reason) =>
                transaction.notNeeded({ effect: "archive.blob.write", reason }),
              commitArchive: (operation) =>
                transaction.record(
                  "archive.commit",
                  operation,
                  async (result) =>
                    result.ok &&
                    (await checkArchivePath(result.value.snapshotPath)) &&
                    (result.value.stubsPath === null ||
                      (await checkArchivePath(result.value.stubsPath))),
                ),
              skipCommit: (reason) =>
                transaction.notNeeded({ effect: "archive.commit", reason }),
            },
          );
          stageBox.current = staged;
        },
      );

      if (outcome.kind !== "ran") {
        const refused = portalStateRefusal(
          outcome.kind,
          "Capture payload was not staged",
          captureAddRepairs.held,
          archiveRefusalText,
        );
        return context.result(
          {
            commandIdentity: captureAddIdentity,
            causeCode: refused.causeCode,
          },
          refused.record,
        );
      }

      const classified = classifyStagedResult(
        stageBox.current,
        outcome.proof.transactionState,
        folderCheck.value,
        request.value.kind,
      );
      if (!classified.ok) {
        if (
          classified.causeCode === "DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT" ||
          classified.causeCode === "DOMAIN_COMPASS_PARTIAL_DOWNLOAD"
        ) {
          return context.result(
            {
              commandIdentity: captureAddIdentity,
              causeCode: classified.causeCode,
            },
            {
              message: formatPortalRefusalText(
                classified.reason,
                classified.repair,
              ),
              data: null,
              transaction: outcome.proof,
            },
          );
        }
        return context.result(
          {
            commandIdentity: captureAddIdentity,
            causeCode: classified.causeCode,
          },
          portalRefusalRecord(classified.reason, classified.repair),
        );
      }
      return context.result(
        {
          commandIdentity: captureAddIdentity,
          causeCode: classified.causeCode,
        },
        {
          message: classified.message,
          data: classified.data,
          transaction: outcome.proof,
        },
      );
    },
  });
}
