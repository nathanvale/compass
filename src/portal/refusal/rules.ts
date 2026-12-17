import type { CauseTable } from "agent-cli-kernel";
import { commonCauses, station } from "agent-cli-kernel";
import type { PortalConfig } from "../rules.ts";

const nextRefusalRow = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "next",
} as const;

const handoffRefusalRow = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "handoff",
} as const;

const transientRefusalRow = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "transient",
  exitCode: 75,
  retryable: true,
  guidance: "next",
} as const;

export const portalRefusalMap = {
  ...commonCauses,
  DOMAIN_COMPASS_CONFIG_MISSING: nextRefusalRow,
  DOMAIN_COMPASS_MAIL_CONFIG_MISSING: nextRefusalRow,
  DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE: nextRefusalRow,
  DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_MISSING: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_EXPIRED: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT: nextRefusalRow,
  DOMAIN_COMPASS_PORTAL_CHALLENGED: handoffRefusalRow,
  DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_INPUT_EMPTY: nextRefusalRow,
  DOMAIN_COMPASS_WINDOW_INVALID: nextRefusalRow,
  DOMAIN_COMPASS_WINDOW_TRUNCATED: nextRefusalRow,
  DOMAIN_COMPASS_PATH_REFUSED: nextRefusalRow,
  DOMAIN_COMPASS_CAPTURE_REFUSED: nextRefusalRow,
  DOMAIN_COMPASS_CAPTURE_CONFLICT: handoffRefusalRow,
  DOMAIN_COMPASS_HELD: handoffRefusalRow,
  DOMAIN_COMPASS_UNRESOLVED: handoffRefusalRow,
  DOMAIN_COMPASS_STATE_UNAVAILABLE: handoffRefusalRow,
  DOMAIN_COMPASS_SESSION_UNCONFIRMED: {
    ...handoffRefusalRow,
    outcome: "failed",
    transactionState: "unknown",
  },
  DOMAIN_COMPASS_PARTIAL_DOWNLOAD: {
    ...handoffRefusalRow,
    outcome: "failed",
    transactionState: "unknown",
  },
  DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT: {
    ...handoffRefusalRow,
    outcome: "failed",
    transactionState: "partially-completed",
  },
  TRANSIENT_COMPASS_PORTAL_UNAVAILABLE: transientRefusalRow,
  TRANSIENT_COMPASS_MAIL_UNAVAILABLE: transientRefusalRow,
} as const satisfies CauseTable;

export const noActionRequest = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
} as const;

export const noActionRecord = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

export const portalRuleWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

export const portalActionStep = {
  kind: "command",
  command: "compass.pending",
  args: [],
} as const;

export const portalRefusalText =
  "Run compass pending to see the unfinished operation, then inspect local Keychain custody before retrying.";

export const archiveRefusalText =
  "Run compass pending to see the unfinished archive operation, inspect --out-dir and any batch output, then resolve before retrying.";

export const portalChallengeText =
  "Use Mail ingestion or human-attended browser capture for this Portal instead of live Portal requests.";

export function buildPortalChallengeRule<const Identity extends string>(
  identity: Identity,
) {
  return station(portalRefusalMap, {
    ...portalRuleWords,
    commandIdentity: identity,
    causeCode: "DOMAIN_COMPASS_PORTAL_CHALLENGED",
    trigger:
      "The Portal returned an anti-bot challenge (cf-mitigated: challenge) blocking automated requests.",
    repairAction: portalChallengeText,
    guidance: {
      handoff: {
        owner: "human",
        reason:
          "The Portal returned a Cloudflare anti-bot challenge that automated requests cannot bypass.",
        inspect: [
          {
            kind: "instruction",
            text: portalChallengeText,
          },
        ],
      },
    },
    independentObservable: `${identity}:portal-challenged`,
  });
}

function portalChallengeRefusal(config: PortalConfig) {
  return {
    causeCode: "DOMAIN_COMPASS_PORTAL_CHALLENGED" as const,
    record: portalRefusalRecord(
      `Portal ${config.portalOrigin.value} returned a Cloudflare anti-bot challenge.`,
      portalChallengeText,
    ),
  };
}

export function formatPortalRefusalText(
  message: string,
  repairAction: string,
): string {
  const trimmedMessage = message.trimEnd();
  if (/^\s*Repair:\s*/m.test(trimmedMessage)) return trimmedMessage;
  const cleanedRepair = repairAction.replace(/^Repair:\s*/i, "").trim();
  return `${trimmedMessage}\nRepair: ${cleanedRepair}`;
}

export function portalRefusalRecord(message: string, repairAction: string) {
  return {
    message: formatPortalRefusalText(message, repairAction),
    data: null,
    effects: noActionRecord,
  } as const;
}

function sessionPortalRefusal(config: PortalConfig) {
  if (config.kind === "browser-cookie-only") {
    return {
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT" as const,
      record: portalRefusalRecord(
        `Stored Session for ${config.portalOrigin.value} is expired.`,
        "Sign in to the Portal in a browser, save the active cookie to a local file, and run compass session import --file <path>.",
      ),
    };
  }
  return {
    causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED" as const,
    record: portalRefusalRecord(
      `Stored Session for ${config.portalOrigin.value} is expired.`,
      "Run compass session refresh to renew the expired Session.",
    ),
  };
}

export function portalReadRefusal(
  outcome:
    | { readonly kind: "challenged" }
    | { readonly kind: "expired" }
    | { readonly kind: "unavailable"; readonly reason: string },
  config: PortalConfig,
  unavailableRepairText: string,
) {
  switch (outcome.kind) {
    case "challenged":
      return portalChallengeRefusal(config);
    case "expired":
      return sessionPortalRefusal(config);
    case "unavailable":
      return {
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE" as const,
        record: {
          message: formatPortalRefusalText(
            outcome.reason,
            unavailableRepairText,
          ),
          data: null,
          effects: noActionRecord,
          retryDelayMilliseconds: 2_000,
        },
      };
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

export function portalFeedReadRefusal(
  outcome:
    | { readonly kind: "challenged" }
    | { readonly kind: "expired" }
    | { readonly kind: "truncated"; readonly pagesFetched: number }
    | { readonly kind: "unavailable"; readonly reason: string },
  config: PortalConfig,
  unavailableRepairText: string,
) {
  if (outcome.kind === "truncated") {
    return {
      causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED" as const,
      record: portalRefusalRecord(
        `Portal feed exceeded the maximum page limit (${String(outcome.pagesFetched)} pages) before completing the requested window.`,
        "Narrow the --since/--until window so fewer pages match, then retry.",
      ),
    };
  }
  return portalReadRefusal(outcome, config, unavailableRepairText);
}

const downloadRetryBounds = {
  kind: "bounded",
  minimumMilliseconds: 1_000,
  maximumMilliseconds: 30_000,
} as const;

export function buildPortalDownloadRules<
  const Identity extends string,
>(options: {
  readonly identity: Identity;
  readonly pathRefusedTrigger: string;
  readonly pathRefusedRepair: string;
  readonly unavailableRepair: string;
  readonly heldRepair: string;
  readonly partialTrigger: string;
  readonly partialReason: string;
  readonly partialRepair: string;
}) {
  const { identity } = options;
  const configRepair =
    "Create portal.json with mode 0600 inside a 0700 config folder using a valid HTTPS portalOrigin.";
  const sessionMissingRepair =
    "Run compass session import --file <path> to store a Session cookie in Keychain.";
  const sessionExpiredRefreshRepair =
    "Run compass session refresh to renew the expired Session.";
  const sessionExpiredImportRepair =
    "Sign in to the Portal in a browser, save the active cookie to a local file, and run compass session import --file <path>.";
  const stateUnavailableRepair =
    "Check the local state folder permissions and disk space, then retry.";

  return [
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      trigger: options.pathRefusedTrigger,
      repairAction: options.pathRefusedRepair,
      guidance: {
        next: { kind: "instruction", text: options.pathRefusedRepair },
      },
      independentObservable: `${identity}:path-refused`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
      trigger:
        "Local portal.json is missing, unreadable, has unsafe permissions, or has an invalid Portal origin.",
      repairAction: configRepair,
      guidance: { next: { kind: "instruction", text: configRepair } },
      independentObservable: `${identity}:config-missing`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
      trigger: "No Session cookie is stored in Keychain for this Portal.",
      repairAction: sessionMissingRepair,
      guidance: {
        next: { kind: "instruction", text: sessionMissingRepair },
      },
      independentObservable: `${identity}:session-missing`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
      trigger:
        "The stored Session cookie for a 1Password-backed Portal was rejected by the Portal.",
      repairAction: sessionExpiredRefreshRepair,
      guidance: {
        next: { kind: "command", command: "compass.session.refresh", args: [] },
      },
      independentObservable: `${identity}:session-expired`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT",
      trigger:
        "The stored Session cookie for a browser-cookie-only Portal was rejected by the Portal.",
      repairAction: sessionExpiredImportRepair,
      guidance: {
        next: { kind: "instruction", text: sessionExpiredImportRepair },
      },
      independentObservable: `${identity}:session-expired-import`,
    }),
    buildPortalChallengeRule(identity),
    station(portalRefusalMap, {
      commandIdentity: identity,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      trigger:
        "The Portal could not be reached, timed out, returned an error, or exceeded the response limit.",
      repairAction: options.unavailableRepair,
      guidance: { next: { kind: "retry" } },
      retryDelayPolicy: downloadRetryBounds,
      reachability: "required",
      unreachableRationale: null,
      independentObservable: `${identity}:portal-unavailable`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_HELD",
      trigger: "Another operation for this Portal is already running.",
      repairAction: options.heldRepair,
      guidance: {
        handoff: {
          owner: "human",
          reason: "Another operation for this Portal is running.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:held`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_UNRESOLVED",
      trigger: "An earlier operation for this Portal did not finish.",
      repairAction: portalRefusalText,
      guidance: {
        handoff: {
          owner: "human",
          reason: "An earlier operation for this Portal did not finish.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:unresolved`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      trigger: "The local state journal could not start a transaction.",
      repairAction: stateUnavailableRepair,
      guidance: {
        handoff: {
          owner: "human",
          reason: "The local state journal could not start a transaction.",
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:state-unavailable`,
    }),
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      trigger: options.partialTrigger,
      repairAction: options.partialRepair,
      guidance: {
        handoff: {
          owner: "human",
          reason: options.partialReason,
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:partial-download`,
    }),
  ] as const;
}

export function portalStateRequest(
  command: string,
  portalOrigin: string,
  outputTarget: string,
  facts: Readonly<Record<string, string>>,
) {
  return {
    command,
    scope: {
      resources: [{ resource: "attachment-output", path: outputTarget }],
    },
    facts: { portalOrigin, outputTarget, ...facts },
    supersedeUnresolved: true,
  } as const;
}

export function buildArchiveStateRules<const Identity extends string>(options: {
  readonly identity: Identity;
  readonly heldRepair: string;
  readonly stateUnavailableTrigger: string;
  readonly stateUnavailableReason: string;
  readonly stateUnavailableRepair: string;
}) {
  const { identity } = options;
  return [
    station(portalRefusalMap, {
      ...portalRuleWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_COMPASS_HELD",
      trigger:
        "Another operation on this Ingestion archive is already running.",
      repairAction: options.heldRepair,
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
      repairAction: archiveRefusalText,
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
      trigger: options.stateUnavailableTrigger,
      repairAction: options.stateUnavailableRepair,
      guidance: {
        handoff: {
          owner: "human",
          reason: options.stateUnavailableReason,
          inspect: [portalActionStep],
        },
      },
      independentObservable: `${identity}:state-unavailable`,
    }),
  ] as const;
}

export function portalStateRefusal(
  kind: string,
  subject: string,
  heldRepair: string,
  unresolvedRepair: string = portalRefusalText,
) {
  const stateUnavailableRepair =
    "Check the local state folder permissions and disk space, then retry.";
  if (kind === "held-lock") {
    return {
      causeCode: "DOMAIN_COMPASS_HELD" as const,
      record: portalRefusalRecord(`${subject}: ${kind}.`, heldRepair),
    };
  }
  if (kind === "unresolved-case") {
    return {
      causeCode: "DOMAIN_COMPASS_UNRESOLVED" as const,
      record: portalRefusalRecord(`${subject}: ${kind}.`, unresolvedRepair),
    };
  }
  return {
    causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE" as const,
    record: portalRefusalRecord(`${subject}: ${kind}.`, stateUnavailableRepair),
  };
}
