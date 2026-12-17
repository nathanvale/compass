import type { commonCauses } from "agent-cli-kernel";
import { station } from "agent-cli-kernel";
import {
  buildArchiveStateRules,
  portalActionStep,
  portalRefusalMap,
  portalRuleWords,
} from "../portal/refusal/rules.ts";

export const captureAddCompleted =
  "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const captureAddUnchanged =
  "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;
export const captureAddIdentity = "compass.capture.add";

export const captureAddRepairs = {
  path: "Pass a valid non-symlink Ingestion archive directory to --out-dir.",
  refused:
    "Pass either --stub-id <id> OR both --title <title> and --occurred <iso> with a regular non-symlink .pdf, .docx, .png, .jpg, .jpeg, .txt, or .md document up to 50 MiB.",
  conflict:
    "Run compass capture stubs --out-dir <dir> --all to inspect existing Portal stubs and staged metadata before retrying.",
  standaloneConflict:
    "Inspect snapshots/capture/<fingerprint>.json under --out-dir and retry with matching --title and --occurred metadata.",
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

export const captureAddOptions = [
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

export function buildCaptureAddRules() {
  const identity = captureAddIdentity;
  return [
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: captureAddCompleted,
      trigger:
        "Capture payload was verified and staged into the Ingestion archive in publish-last order without writing a BatchV1 file.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: `${identity}:completed`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: captureAddUnchanged,
      trigger:
        "Capture payload was already staged in the Ingestion archive with matching ContentFingerprint and verified archive integrity.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: `${identity}:already-present`,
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
            { kind: "instruction", text: captureAddRepairs.conflict },
            {
              kind: "instruction",
              text: captureAddRepairs.standaloneConflict,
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
        "The local state journal or Ingestion archive failed before staging wrote any archive files.",
      stateUnavailableReason:
        "The local state journal or Ingestion archive could not be prepared.",
      stateUnavailableRepair: captureAddRepairs.stateUnavailable,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT",
      trigger:
        "Capture staging committed the CAS blob but stopped before committing the snapshot or Portal stub index.",
      repairAction: captureAddRepairs.partialUnknown,
      guidance: {
        handoff: {
          owner: "human",
          reason:
            "Capture staging partially completed and stopped before all archive writes finished.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:partial-completed`,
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
