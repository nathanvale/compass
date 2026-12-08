import type { CauseTable } from "agent-cli-kernel";
import { commonCauses } from "agent-cli-kernel";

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

export const portalRefusalMap = {
  ...commonCauses,
  DOMAIN_COMPASS_CONFIG_MISSING: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_MISSING: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_EXPIRED: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT: nextRefusalRow,
  DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE: nextRefusalRow,
  DOMAIN_COMPASS_SESSION_INPUT_EMPTY: nextRefusalRow,
  DOMAIN_COMPASS_HELD: handoffRefusalRow,
  DOMAIN_COMPASS_UNRESOLVED: handoffRefusalRow,
  DOMAIN_COMPASS_STATE_UNAVAILABLE: handoffRefusalRow,
  DOMAIN_COMPASS_SESSION_UNCONFIRMED: {
    ...handoffRefusalRow,
    outcome: "failed",
    transactionState: "unknown",
  },
  TRANSIENT_COMPASS_PORTAL_UNAVAILABLE: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "transient",
    exitCode: 75,
    retryable: true,
    guidance: "next",
  },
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

export function formatPortalRefusalText(
  message: string,
  repairAction: string,
): string {
  const trimmedMessage = message.trimEnd();
  if (/\bRepair:\s*/.test(trimmedMessage)) return trimmedMessage;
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
