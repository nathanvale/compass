import type { ProgramsCapability, commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { CliHelpGroup } from "./cli-help.ts";
import {
  readCredentialMapLabel,
  readPortalConfigFolder,
} from "./portal-config.ts";
import {
  buildPortalChallengeRule,
  formatPortalRefusalText,
  noActionRecord,
  noActionRequest,
  portalActionStep,
  portalChallengeText,
  portalRefusalMap,
  portalRefusalRecord,
  portalRefusalText,
  portalRuleWords,
} from "../portal/refusal/rules.ts";
import type {
  PortalOrigin,
  RedactedSession,
  RefreshMode,
  RuleCheck,
} from "../portal/rules.ts";
import type { PortalProbe } from "../portal/session-probe.ts";
import type { CredentialRefreshAdapter } from "../session/adapter.ts";
import type { SessionAdapter } from "../session/rules.ts";
import { recordSessionAdapter } from "../session/adapter.ts";

type SessionRefreshSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly refreshAdapter: CredentialRefreshAdapter;
  readonly probeSession: PortalProbe;
  readonly state: ReturnType<typeof stateAddon>;
};

type RefreshPreparation =
  | {
      readonly ok: true;
      readonly origin: PortalOrigin;
      readonly refreshMode: RefreshMode;
      readonly session: RedactedSession;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_CONFIG_MISSING"
        | "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE"
        | "DOMAIN_COMPASS_PORTAL_CHALLENGED"
        | "DOMAIN_COMPASS_SESSION_EXPIRED"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
        | "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE";
      readonly message: string;
      readonly repairAction: string;
    };

const identity = "compass.session.refresh";
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const configRepairText =
  "Create portal.json with mode 0600 inside a 0700 config folder using a valid HTTPS portalOrigin.";
const credentialsUnavailableRepairText =
  "Check 1password.json and 1Password access, or run compass session import --file <path>.";
const refreshExpiredRepairText =
  "Sign in to the Portal in a browser and update the 1Password entry or run compass session import --file <path>.";
const refreshUnavailableRepairText =
  "Retry compass session refresh once the Portal is reachable.";
const refreshHeldRepairText =
  "Wait for the active Session operation to finish, then run compass session refresh again.";
const stateUnavailableRepairText =
  "Check the local state folder permissions and disk space, then retry.";

async function prepareRefresh(
  setup: SessionRefreshSetup,
  programs: ProgramsCapability,
  signal: AbortSignal,
): Promise<RefreshPreparation> {
  if (!setup.stateFolder.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      message: setup.stateFolder.reason,
      repairAction: stateUnavailableRepairText,
    };
  }
  const loaded = readPortalConfigFolder(setup.configFolder);
  if (!loaded.ok || !setup.configFolder.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
      message: loaded.ok ? "Missing config folder." : loaded.reason,
      repairAction: configRepairText,
    };
  }
  if (loaded.value.kind !== "one-password") {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
      message:
        "Portal config uses browser-cookie-only mode; 1Password refresh is not configured.",
      repairAction: credentialsUnavailableRepairText,
    };
  }
  const entry = readCredentialMapLabel(
    setup.configFolder.value,
    loaded.value.credentialLabel,
  );
  if (!entry.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
      message: entry.reason,
      repairAction: credentialsUnavailableRepairText,
    };
  }
  const credential = await setup.refreshAdapter({
    origin: loaded.value.portalOrigin,
    credentialEntry: entry.value,
    refreshMode: loaded.value.refreshMode,
    programs,
  });
  if (!credential.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
      message: credential.reason,
      repairAction: credentialsUnavailableRepairText,
    };
  }
  const probe = await setup.probeSession(
    loaded.value.portalOrigin,
    credential.session,
    signal,
  );
  switch (probe.kind) {
    case "challenged":
      return {
        ok: false,
        causeCode: "DOMAIN_COMPASS_PORTAL_CHALLENGED",
        message: `Portal ${loaded.value.portalOrigin.value} returned a Cloudflare anti-bot challenge.`,
        repairAction: portalChallengeText,
      };
    case "expired":
      return {
        ok: false,
        causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
        message: `Refreshed Session for ${loaded.value.portalOrigin.value} was rejected by the Portal.`,
        repairAction: refreshExpiredRepairText,
      };
    case "unavailable":
      return {
        ok: false,
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        message: probe.reason,
        repairAction: refreshUnavailableRepairText,
      };
    case "valid":
      return {
        ok: true,
        origin: loaded.value.portalOrigin,
        refreshMode: loaded.value.refreshMode,
        session: credential.session,
      };
    default: {
      const unhandled: never = probe;
      return unhandled;
    }
  }
}

export function buildSessionRefreshCommands(setup: SessionRefreshSetup) {
  return changing({
    identity,
    route: ["session", "refresh"],
    group: "Session" satisfies CliHelpGroup,
    summary:
      "Renew a Portal Session through 1Password and store it in macOS Keychain.",
    input: noActionRequest,
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["session.store"],
    ifNoResult: setup.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_COMPASS_HELD",
    unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: completed,
        trigger:
          "A valid Session was read from 1Password, verified, and stored in Keychain.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.session.refresh:stored",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
        trigger:
          "Local portal.json is missing, unreadable, has unsafe permissions, or has an invalid Portal origin.",
        repairAction: configRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: configRepairText,
          },
        },
        independentObservable: "compass.session.refresh:config-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
        trigger:
          "1Password refresh is not configured, the Credential label is missing from 1password.json, or 1Password could not supply a Session.",
        repairAction: credentialsUnavailableRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: credentialsUnavailableRepairText,
          },
        },
        independentObservable:
          "compass.session.refresh:credentials-unavailable",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
        trigger:
          "The Session returned by 1Password was rejected by the Portal.",
        repairAction: refreshExpiredRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: refreshExpiredRepairText,
          },
        },
        independentObservable: "compass.session.refresh:session-expired",
      }),
      buildPortalChallengeRule(identity),
      station(portalRefusalMap, {
        commandIdentity: identity,
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        trigger: "The Portal could not be reached to verify the Session.",
        repairAction: refreshUnavailableRepairText,
        guidance: { next: { kind: "retry" } },
        retryDelayPolicy: {
          kind: "bounded",
          minimumMilliseconds: 1_000,
          maximumMilliseconds: 30_000,
        },
        reachability: "required",
        unreachableRationale: null,
        independentObservable: "compass.session.refresh:portal-unavailable",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_HELD",
        trigger: "Another Session change for this Portal is already running.",
        repairAction: refreshHeldRepairText,
        guidance: {
          handoff: {
            owner: "human",
            reason: "Another Session change for this Portal is running.",
            inspect: [portalActionStep],
          },
        },
        independentObservable: "compass.session.refresh:held",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_UNRESOLVED",
        trigger: "An earlier Session change for this Portal did not finish.",
        repairAction: portalRefusalText,
        guidance: {
          handoff: {
            owner: "human",
            reason: "An earlier Session change for this Portal did not finish.",
            inspect: [portalActionStep],
          },
        },
        independentObservable: "compass.session.refresh:unresolved",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
        trigger: "The local state journal could not start a transaction.",
        repairAction: stateUnavailableRepairText,
        guidance: {
          handoff: {
            owner: "human",
            reason: "The local state journal could not start a transaction.",
            inspect: [portalActionStep],
          },
        },
        independentObservable: "compass.session.refresh:state-unavailable",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
        trigger: "Keychain storage did not confirm the refreshed Session.",
        repairAction: portalRefusalText,
        guidance: {
          handoff: {
            owner: "human",
            reason: "Keychain storage did not confirm the refreshed Session.",
            inspect: [portalActionStep],
          },
        },
        independentObservable: "compass.session.refresh:unconfirmed",
      }),
    ],
    run: async (_input, context) => {
      const prepared = await prepareRefresh(
        setup,
        context.programs,
        context.signal,
      );
      if (!prepared.ok) {
        if (prepared.causeCode === "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE") {
          return context.result(
            {
              commandIdentity: identity,
              causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
            },
            {
              message: formatPortalRefusalText(
                prepared.message,
                prepared.repairAction,
              ),
              data: null,
              effects: noActionRecord,
              retryDelayMilliseconds: 2_000,
            },
          );
        }
        return context.result(
          { commandIdentity: identity, causeCode: prepared.causeCode },
          portalRefusalRecord(prepared.message, prepared.repairAction),
        );
      }
      const { origin, refreshMode, session } = prepared;
      const stored = await recordSessionAdapter({
        command: identity,
        origin,
        session,
        facts: { portalOrigin: origin.value, refreshMode },
        state: setup.state,
        stateCapability: context.state,
        sessionAdapter: setup.sessionAdapter,
        programs: context.programs,
      });
      if (stored.kind === "refused") {
        const repairAction =
          stored.causeCode === "DOMAIN_COMPASS_HELD"
            ? refreshHeldRepairText
            : stored.causeCode === "DOMAIN_COMPASS_UNRESOLVED"
              ? portalRefusalText
              : stateUnavailableRepairText;
        return context.result(
          { commandIdentity: identity, causeCode: stored.causeCode },
          portalRefusalRecord(
            `Session was not refreshed: ${stored.reason}.`,
            repairAction,
          ),
        );
      }
      if (stored.kind === "unconfirmed") {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
          },
          {
            message: formatPortalRefusalText(
              `Refreshed Session storage could not be confirmed for ${origin.value}.`,
              portalRefusalText,
            ),
            data: null,
            transaction: stored.proof,
          },
        );
      }
      return context.result(
        { commandIdentity: identity, causeCode: completed },
        {
          message: `Refreshed Session in Keychain for ${origin.value}.`,
          data: {
            portalOrigin: origin.value,
            refreshMode,
            stored: true,
          },
          transaction: stored.proof,
        },
      );
    },
  });
}
