import type { commonCauses } from "agent-cli-kernel";
import { station } from "agent-cli-kernel";
import type { MailRefusalCode } from "./mail-attachment.ts";
import {
  formatPortalRefusalText,
  noActionRecord,
  portalActionStep,
  portalRefusalMap,
  portalRefusalRecord,
  portalRefusalText,
  portalRuleWords,
} from "./portal-refusal.ts";

export const mailExportIdentity = "compass.mail.export";
export const mailExportCompleted =
  "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const preconditionUnmet =
  "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses;
const mailRetryBounds = {
  kind: "bounded",
  minimumMilliseconds: 1_000,
  maximumMilliseconds: 30_000,
} as const;

export const mailExportRepairs = {
  windowInvalid:
    "Pass ISO-8601 timestamps with timezone offset or Z with --since strictly earlier than --until and --lookback-days between 0 and 30.",
  windowTruncated:
    "Narrow the --since/--until window so fewer Mail items match, then retry.",
  subjectInvalid:
    "Pass either --record <id> or --party <pk1_64-hex-chars>, never both.",
  pathRefused:
    "Pass a valid non-symlink directory to --out-dir and a valid non-symlink file path to --batch-out.",
  batchInsideOutDir: "Pass a --batch-out file path outside --out-dir.",
  mailConfig:
    "Create mail.json with mode 0600 inside a 0700 config folder using a valid gog or eml-folder provider and at least one School ID.",
  mailProvider:
    "Install gog v0.48.1 on PATH and verify its client configuration, or verify the configured eml-folder path is a readable directory.",
  mailCredential:
    "Authenticate the configured gog account or supply the required keyring password, then retry compass mail export.",
  mailUnavailable:
    "Retry compass mail export once the Mail source is reachable.",
  held: "Wait for the active Ingestion archive operation to finish, then run compass mail export again.",
  stateUnavailable:
    "Check the local state and archive folder permissions and disk space, then retry.",
  partialExport:
    "Run compass pending and inspect the Ingestion archive; --batch-out was not written. Claim Check skips downloads only for attachments with committed snapshots, while already-written uncommitted CAS blobs deduplicate on retry.",
  partialExportUnknown:
    "Run compass pending and inspect the Ingestion archive and --batch-out before retrying. Claim Check skips downloads only for attachments with committed snapshots, while already-written uncommitted CAS blobs deduplicate on retry.",
} as const;

export function mailExportRefusalResponse(
  causeCode: MailRefusalCode | "DOMAIN_COMPASS_STATE_UNAVAILABLE",
  reason: string,
) {
  switch (causeCode) {
    case "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE":
      return {
        causeCode,
        record: portalRefusalRecord(reason, mailExportRepairs.mailProvider),
      };
    case "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED":
      return {
        causeCode,
        record: portalRefusalRecord(reason, mailExportRepairs.mailCredential),
      };
    case "DOMAIN_COMPASS_STATE_UNAVAILABLE":
      return {
        causeCode,
        record: portalRefusalRecord(reason, mailExportRepairs.stateUnavailable),
      };
    case "TRANSIENT_COMPASS_MAIL_UNAVAILABLE":
      return {
        causeCode,
        record: {
          message: formatPortalRefusalText(
            reason,
            mailExportRepairs.mailUnavailable,
          ),
          data: null,
          effects: noActionRecord,
          retryDelayMilliseconds: 2_000,
        },
      };
    default: {
      const unhandled: never = causeCode;
      return unhandled;
    }
  }
}

export function buildMailExportRules() {
  const identity = mailExportIdentity;
  return [
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: mailExportCompleted,
      trigger:
        "Mail messages were classified, attachments were archived via Claim Check, snapshots and indexes committed, and BatchV1 was written atomically last.",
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
      repairAction: mailExportRepairs.pathRefused,
      guidance: {
        next: { kind: "instruction", text: mailExportRepairs.pathRefused },
      },
      independentObservable: `${identity}:path-refused`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      trigger:
        "The --since, --until, --lookback-days, or --store-epoch value is invalid, or --since is not strictly earlier than --until.",
      repairAction: mailExportRepairs.windowInvalid,
      guidance: {
        next: { kind: "instruction", text: mailExportRepairs.windowInvalid },
      },
      independentObservable: `${identity}:window-invalid`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: preconditionUnmet,
      trigger:
        "Neither --record nor --party was provided, or the subject value is invalid.",
      repairAction: mailExportRepairs.subjectInvalid,
      guidance: {
        next: { kind: "instruction", text: mailExportRepairs.subjectInvalid },
      },
      independentObservable: `${identity}:subject-invalid`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
      trigger:
        "Mail search paging or BatchV1 item count exceeded its maximum limit before writing --batch-out.",
      repairAction: mailExportRepairs.windowTruncated,
      guidance: {
        next: { kind: "instruction", text: mailExportRepairs.windowTruncated },
      },
      independentObservable: `${identity}:window-truncated`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_MAIL_CONFIG_MISSING",
      trigger:
        "Local mail.json is missing, unreadable, has unsafe permissions, or failed schema validation.",
      repairAction: mailExportRepairs.mailConfig,
      guidance: {
        next: { kind: "instruction", text: mailExportRepairs.mailConfig },
      },
      independentObservable: `${identity}:config-missing`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      trigger:
        "The configured gog executable or eml-folder Mail source is missing, misconfigured, or unreadable.",
      repairAction: mailExportRepairs.mailProvider,
      guidance: {
        next: { kind: "instruction", text: mailExportRepairs.mailProvider },
      },
      independentObservable: `${identity}:provider-unavailable`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      trigger:
        "The configured Mail source rejected credentials, keyring access, or account permissions before any blob write.",
      repairAction: mailExportRepairs.mailCredential,
      guidance: {
        next: { kind: "instruction", text: mailExportRepairs.mailCredential },
      },
      independentObservable: `${identity}:credential-failed`,
    }),
    station(portalRefusalMap, {
      commandIdentity: identity,
      causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      trigger:
        "The Mail source was temporarily unreachable, rate-limited, truncated, or aborted before any blob write.",
      repairAction: mailExportRepairs.mailUnavailable,
      guidance: { next: { kind: "retry" } },
      retryDelayPolicy: mailRetryBounds,
      reachability: "required",
      unreachableRationale: null,
      independentObservable: `${identity}:transient-unavailable`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_HELD",
      trigger:
        "Another operation on this Ingestion archive is already running.",
      repairAction: mailExportRepairs.held,
      guidance: {
        handoff: {
          owner: "human",
          reason: "Another operation on this Ingestion archive is running.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:held`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_UNRESOLVED",
      trigger: "An earlier operation on this Ingestion archive did not finish.",
      repairAction: portalRefusalText,
      guidance: {
        handoff: {
          owner: "human",
          reason:
            "An earlier operation on this Ingestion archive did not finish.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:unresolved`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      trigger:
        "The local state journal or Ingestion archive failed before any blob write.",
      repairAction: mailExportRepairs.stateUnavailable,
      guidance: {
        handoff: {
          owner: "human",
          reason:
            "The local state journal or Ingestion archive failed before any blob write.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:state-unavailable`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT",
      trigger:
        "A systemic Mail source or disk failure aborted export after one or more blobs or snapshots were written; --batch-out was not written.",
      repairAction: mailExportRepairs.partialExport,
      guidance: {
        handoff: {
          owner: "human",
          reason:
            "Mail export stopped after partial archive writes; --batch-out was not written.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:partial-export`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      trigger:
        "Writing or confirming --batch-out failed after committing the Ingestion archive, leaving batch output state unknown.",
      repairAction: mailExportRepairs.partialExportUnknown,
      guidance: {
        handoff: {
          owner: "human",
          reason:
            "Mail export failed while writing --batch-out after committing the Ingestion archive; batch output state is unknown.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:partial-unknown`,
    }),
  ] as const;
}
