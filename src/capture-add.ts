import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { checkAttachmentFolder } from "./attachment-path.ts";
import { maxCaptureBytes, readCapturePayload } from "./capture-payload.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import type { IsoTimestamp } from "./feed-export.ts";
import { buildIngestionArchive } from "./ingestion-archive.ts";
import type { StageCaptureResult } from "./ingestion-archive-capture.ts";
import { checkArchivePath } from "./ingestion-archive-store.ts";
import type { PortalStubId } from "./mail-config.ts";
import { ByteLimit } from "./mail-config.ts";
import {
  buildArchiveStateRules,
  formatPortalRefusalText,
  noActionRequest,
  portalActionStep,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
  portalStateRefusal,
} from "./portal-refusal.ts";
import type { RuleCheck } from "./rules.ts";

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
  readonly parseRequest: (input: {
    readonly "--stub-id"?: string | undefined;
    readonly "--title"?: string | undefined;
    readonly "--occurred"?: string | undefined;
  }) => RuleCheck<CaptureAddRequest>;
};

const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const captureAddIdentity = "compass.capture.add";

const captureAddRepairs = {
  path: "Pass a valid non-symlink Ingestion archive directory to --out-dir.",
  refused:
    "Pass either --stub-id <id> OR both --title <title> and --occurred <iso> with a regular non-symlink .pdf, .docx, .png, .jpg, .jpeg, .txt, or .md document up to 50 MiB.",
  conflict:
    "Run compass capture stubs --out-dir <dir> --all to inspect existing Portal stubs and staged metadata before retrying.",
  held: "Wait for the active Ingestion archive operation to finish, then retry compass capture add.",
  stateUnavailable:
    "Check the local state and Ingestion archive folder permissions and disk space, then retry.",
  partialUnknown:
    "Run compass pending and inspect the Ingestion archive before retrying compass capture add.",
} as const;

const stringSlot = (maxLength: number) =>
  ({
    kind: "string",
    minLength: 1,
    maxLength,
    choices: null,
    pattern: null,
  }) as const;

function buildCaptureAddStations() {
  const identity = captureAddIdentity;
  return [
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: completed,
      trigger:
        "Capture payload was verified and staged into the Ingestion archive in publish-last order without writing a BatchV1 file.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: `${identity}:completed`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_CAPTURE_REFUSED",
      trigger:
        "The capture flags were invalid or the payload failed extension, symlink, size, magic-byte, or text-content checks.",
      repairAction: captureAddRepairs.refused,
      guidance: {
        next: { kind: "instruction", text: captureAddRepairs.refused },
      },
      independentObservable: `${identity}:capture-refused`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_CAPTURE_CONFLICT",
      trigger:
        "The --stub-id was not found, the stub is already resolved with a different ContentFingerprint, or a standalone capture already exists with conflicting metadata.",
      repairAction: captureAddRepairs.conflict,
      guidance: {
        handoff: {
          owner: "human",
          reason:
            "Capture staging conflicted with existing Portal stub or standalone Captured item metadata.",
          inspect: [
            {
              kind: "instruction",
              text: captureAddRepairs.conflict,
            },
          ],
        },
      },
      independentObservable: `${identity}:capture-conflict`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      trigger: "The --out-dir path is invalid or a symlink.",
      repairAction: captureAddRepairs.path,
      guidance: {
        next: { kind: "instruction", text: captureAddRepairs.path },
      },
      independentObservable: `${identity}:path-refused`,
    }),
    ...buildArchiveStateRules({
      identity,
      heldRepair: captureAddRepairs.held,
      stateUnavailableTrigger:
        "The local state journal or Ingestion archive failed before staging completed.",
      stateUnavailableReason:
        "The local state journal or Ingestion archive could not be prepared.",
      stateUnavailableRepair: captureAddRepairs.stateUnavailable,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      trigger:
        "Staging into the Ingestion archive failed after partial writes or could not be confirmed on disk.",
      repairAction: captureAddRepairs.partialUnknown,
      guidance: {
        handoff: {
          owner: "human",
          reason: "Capture staging did not confirm all archive writes on disk.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:partial-unknown`,
    }),
  ] as const;
}

function classifyStagedResult(
  staged: StageCaptureResult | null,
  transactionState: string,
  outDir: string,
):
  | {
      readonly ok: true;
      readonly message: string;
      readonly data: Readonly<Record<string, string | number>>;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_CAPTURE_CONFLICT"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
        | "DOMAIN_COMPASS_PARTIAL_DOWNLOAD";
      readonly message: string;
      readonly includeTransaction: boolean;
    } {
  if (staged === null) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      message: formatPortalRefusalText(
        "Capture staging did not produce a result.",
        captureAddRepairs.stateUnavailable,
      ),
      includeTransaction: false,
    };
  }
  if (!staged.ok) {
    if (staged.kind === "conflict") {
      return {
        ok: false,
        causeCode: "DOMAIN_COMPASS_CAPTURE_CONFLICT",
        message: formatPortalRefusalText(
          staged.reason,
          captureAddRepairs.conflict,
        ),
        includeTransaction: false,
      };
    }
    return staged.wroteAny
      ? {
          ok: false,
          causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          message: formatPortalRefusalText(
            staged.reason,
            captureAddRepairs.partialUnknown,
          ),
          includeTransaction: true,
        }
      : {
          ok: false,
          causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
          message: formatPortalRefusalText(
            staged.reason,
            captureAddRepairs.stateUnavailable,
          ),
          includeTransaction: false,
        };
  }
  if (transactionState !== "completed") {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      message: formatPortalRefusalText(
        "Capture staging completion could not be confirmed on disk.",
        captureAddRepairs.partialUnknown,
      ),
      includeTransaction: true,
    };
  }
  const summaryVerb =
    staged.value.status === "already-present"
      ? "Capture payload is already staged"
      : "Staged Capture payload";
  return {
    ok: true,
    message: `${summaryVerb} (${staged.value.locator}) in ${outDir}.`,
    data: {
      status: staged.value.status,
      mode: staged.value.mode,
      locator: staged.value.locator,
      fingerprint: staged.value.fingerprint.value,
      contentType: staged.value.contentType,
      sizeBytes: staged.value.sizeBytes,
      title: staged.value.title,
      occurred: staged.value.occurred,
      ...(staged.value.stubId === undefined
        ? {}
        : { stubId: staged.value.stubId }),
      ...(staged.value.stubKind === undefined
        ? {}
        : { stubKind: staged.value.stubKind }),
    },
  };
}

function captureAddOption<
  const Name extends string,
  const Required extends boolean,
>(name: Name, summary: string, required: Required, maxLength: number) {
  return {
    name,
    aliases: [],
    summary,
    required,
    repeatable: false,
    value: stringSlot(maxLength),
  } as const;
}

const captureAddOptions = [
  captureAddOption(
    "--file",
    "Local document path to verify and stage (.pdf, .docx, .png, .jpg, .jpeg, .txt, or .md).",
    true,
    2048,
  ),
  captureAddOption(
    "--out-dir",
    "Unified Ingestion archive root directory.",
    true,
    2048,
  ),
  captureAddOption(
    "--stub-id",
    "Portal stub ID to resolve from portal-stubs.json (mutually exclusive with --title and --occurred).",
    false,
    256,
  ),
  captureAddOption(
    "--title",
    "Title for a standalone Captured item (requires --occurred; mutually exclusive with --stub-id).",
    false,
    512,
  ),
  captureAddOption(
    "--occurred",
    "ISO-8601 occurrence timestamp for a standalone Captured item (requires --title; mutually exclusive with --stub-id).",
    false,
    64,
  ),
] as const;

export function buildCaptureAddCommand(setup: CaptureAddSetup) {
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
    stations: buildCaptureAddStations(),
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

      const archive = buildIngestionArchive({ outDir: folderCheck.value });
      const recordedAt = new Date(setup.clock()).toISOString();
      const stageBox: { current: StageCaptureResult | null } = {
        current: null,
      };

      const outcome = await setup.state.transaction(
        context.state,
        {
          command: captureAddIdentity,
          scope: {
            resources: [
              { resource: "ingestion-archive", path: folderCheck.value },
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
          );
          stageBox.current = staged;
          if (!staged.ok) return;
          await transaction.record(
            "archive.blob.write",
            () => Promise.resolve(staged.value.blobPath),
            (blobPath) => checkArchivePath(blobPath),
          );
          await transaction.record(
            "archive.commit",
            () => Promise.resolve(staged.value.snapshotPath),
            (snapshotPath) => checkArchivePath(snapshotPath),
          );
        },
      );

      if (outcome.kind !== "ran") {
        const refused = portalStateRefusal(
          outcome.kind,
          "Capture payload was not staged",
          captureAddRepairs.held,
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
      );
      if (!classified.ok) {
        return context.result(
          {
            commandIdentity: captureAddIdentity,
            causeCode: classified.causeCode,
          },
          classified.includeTransaction
            ? {
                message: classified.message,
                data: null,
                transaction: outcome.proof,
              }
            : portalRefusalRecord(classified.message, ""),
        );
      }
      return context.result(
        { commandIdentity: captureAddIdentity, causeCode: completed },
        {
          message: classified.message,
          data: classified.data,
          transaction: outcome.proof,
        },
      );
    },
  });
}
