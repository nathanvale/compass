import type { commonCauses } from "agent-cli-kernel";
import { changing, command, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { readPortalConfigFolder } from "./portal-config.ts";
import {
  formatPortalRefusalText,
  noActionRecord,
  noActionRequest,
  portalActionStep,
  portalRefusalMap,
  portalRefusalRecord,
  portalRefusalText,
  portalRuleWords,
} from "./portal-refusal.ts";
import type { PortalOrigin, RuleCheck } from "./rules.ts";
import { RedactedSession } from "./rules.ts";
import type { PortalProbe, SessionAdapter } from "./session-adapter.ts";
import { recordSessionAdapter } from "./session-adapter.ts";
import { buildSessionCheckCommand } from "./session-check.ts";

type SessionCommandsSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly probeSession: PortalProbe;
  readonly readSessionInput?: (inputPath: string) => Promise<string>;
  readonly state: ReturnType<typeof stateAddon>;
};

type ImportPreparation =
  | {
      readonly ok: true;
      readonly origin: PortalOrigin;
      readonly session: RedactedSession;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_CONFIG_MISSING"
        | "DOMAIN_COMPASS_SESSION_INPUT_EMPTY"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE";
      readonly message: string;
      readonly repairAction: string;
    };

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const configRepairText =
  "Create portal.json with mode 0600 inside a 0700 config folder using a valid HTTPS portalOrigin.";
const configRepairGuidance = {
  next: { kind: "instruction", text: configRepairText },
} as const;
const sessionMissingRepairText =
  "Run compass session import --file <path> to store a Session cookie in Keychain.";
const sessionExpiredRefreshRepairText =
  "Run compass session refresh to renew the expired Session.";
const sessionExpiredImportRepairText =
  "Sign in to the Portal in a browser, save the active cookie to a local file, and run compass session import --file <path>.";
const statusUnavailableRepairText =
  "Retry compass session status once the Portal is reachable.";
const emptyInputRepairText =
  "Provide a readable file containing a non-empty Session cookie via compass session import --file <path>.";
const importHeldRepairText =
  "Wait for the active Session operation to finish, then run compass session import again.";
const stateUnavailableRepairText =
  "Check the local state folder permissions and disk space, then retry.";

async function readSessionInput(
  setup: SessionCommandsSetup,
  inputPath: string,
): Promise<RuleCheck<RedactedSession>> {
  const reader =
    setup.readSessionInput ??
    (async (path: string) => await Bun.file(path).text());
  try {
    return RedactedSession.parse(await reader(inputPath));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `Could not read Session input at ${inputPath}: ${detail}.`,
    };
  }
}

async function prepareImport(
  setup: SessionCommandsSetup,
  inputPath: string,
): Promise<ImportPreparation> {
  if (!setup.stateFolder.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      message: setup.stateFolder.reason,
      repairAction: stateUnavailableRepairText,
    };
  }
  const loaded = readPortalConfigFolder(setup.configFolder);
  if (!loaded.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
      message: loaded.reason,
      repairAction: configRepairText,
    };
  }
  const parsedSession = await readSessionInput(setup, inputPath);
  if (!parsedSession.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_SESSION_INPUT_EMPTY",
      message: parsedSession.reason,
      repairAction: emptyInputRepairText,
    };
  }
  return {
    ok: true,
    origin: loaded.value.portalOrigin,
    session: parsedSession.value,
  };
}

function buildStatusCommand(setup: SessionCommandsSetup) {
  const identity = "compass.session.status";
  return command({
    identity,
    route: ["session", "status"],
    summary:
      "Check Portal config and Keychain Session validity without printing secrets.",
    input: noActionRequest,
    capabilities: { programs: true },
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: succeeded,
        trigger: "Portal config is valid and the stored Session is active.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.session.status:valid",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
        trigger:
          "Local portal.json is missing, unreadable, has unsafe permissions, or has an invalid Portal origin.",
        repairAction: configRepairText,
        guidance: configRepairGuidance,
        independentObservable: "compass.session.status:config-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
        trigger: "No Session cookie is stored in Keychain for this Portal.",
        repairAction: sessionMissingRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: sessionMissingRepairText,
          },
        },
        independentObservable: "compass.session.status:session-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
        trigger:
          "The stored Session cookie for a 1Password-backed Portal was rejected by the Portal.",
        repairAction: sessionExpiredRefreshRepairText,
        guidance: {
          next: {
            kind: "command",
            command: "compass.session.refresh",
            args: [],
          },
        },
        independentObservable: "compass.session.status:session-expired",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT",
        trigger:
          "The stored Session cookie for a browser-cookie-only Portal was rejected by the Portal.",
        repairAction: sessionExpiredImportRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: sessionExpiredImportRepairText,
          },
        },
        independentObservable: "compass.session.status:session-expired-import",
      }),
      station(portalRefusalMap, {
        commandIdentity: identity,
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        trigger: "The Portal could not be reached or returned a server error.",
        repairAction: statusUnavailableRepairText,
        guidance: { next: { kind: "retry" } },
        retryDelayPolicy: {
          kind: "bounded",
          minimumMilliseconds: 1_000,
          maximumMilliseconds: 30_000,
        },
        reachability: "required",
        unreachableRationale: null,
        independentObservable: "compass.session.status:portal-unavailable",
      }),
    ],
    run: async (_input, context) => {
      const loaded = readPortalConfigFolder(setup.configFolder);
      if (!loaded.ok) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
          },
          portalRefusalRecord(loaded.reason, configRepairText),
        );
      }
      const session = await setup.sessionAdapter.read(
        loaded.value.portalOrigin,
        context.programs,
      );
      if (session === null) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
          },
          portalRefusalRecord(
            `No Session is stored in Keychain for ${loaded.value.portalOrigin.value}.`,
            sessionMissingRepairText,
          ),
        );
      }
      const probe = await setup.probeSession(
        loaded.value.portalOrigin,
        session,
        context.signal,
      );
      if (probe.kind === "expired") {
        if (loaded.value.kind === "browser-cookie-only") {
          return context.result(
            {
              commandIdentity: identity,
              causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT",
            },
            portalRefusalRecord(
              `Stored Session for ${loaded.value.portalOrigin.value} is expired.`,
              sessionExpiredImportRepairText,
            ),
          );
        }
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
          },
          portalRefusalRecord(
            `Stored Session for ${loaded.value.portalOrigin.value} is expired.`,
            sessionExpiredRefreshRepairText,
          ),
        );
      }
      if (probe.kind === "unavailable") {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
          },
          {
            message: formatPortalRefusalText(
              probe.reason,
              statusUnavailableRepairText,
            ),
            data: null,
            effects: noActionRecord,
            retryDelayMilliseconds: 2_000,
          },
        );
      }
      return context.result(
        { commandIdentity: identity, causeCode: succeeded },
        {
          message: `Session for ${loaded.value.portalOrigin.value} is active.`,
          data: {
            portalOrigin: loaded.value.portalOrigin.value,
            mode: loaded.value.kind,
            sessionPresent: true,
            valid: true,
          },
          effects: noActionRecord,
        },
      );
    },
  });
}

function buildImportCommand(setup: SessionCommandsSetup) {
  const identity = "compass.session.import";
  return changing({
    identity,
    route: ["session", "import"],
    summary:
      "Read a Session cookie from a local file and store it in macOS Keychain.",
    input: {
      ...noActionRequest,
      options: [
        {
          name: "--file",
          aliases: [],
          summary: "Path to a local file containing the Session cookie.",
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
      ],
    },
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
        trigger: "The Session cookie was stored and confirmed in Keychain.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.session.import:stored",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
        trigger:
          "Local portal.json is missing, unreadable, has unsafe permissions, or has an invalid Portal origin.",
        repairAction: configRepairText,
        guidance: configRepairGuidance,
        independentObservable: "compass.session.import:config-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_INPUT_EMPTY",
        trigger:
          "The input file was unreadable or did not provide a valid Session cookie.",
        repairAction: emptyInputRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: emptyInputRepairText,
          },
        },
        independentObservable: "compass.session.import:empty-input",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_HELD",
        trigger: "Another Session change for this Portal is already running.",
        repairAction: importHeldRepairText,
        guidance: {
          handoff: {
            owner: "human",
            reason: "Another Session change for this Portal is running.",
            inspect: [portalActionStep],
          },
        },
        independentObservable: "compass.session.import:held",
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
        independentObservable: "compass.session.import:unresolved",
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
        independentObservable: "compass.session.import:state-unavailable",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
        trigger: "Keychain storage did not confirm the written Session.",
        repairAction: portalRefusalText,
        guidance: {
          handoff: {
            owner: "human",
            reason: "Keychain storage did not confirm the written Session.",
            inspect: [portalActionStep],
          },
        },
        independentObservable: "compass.session.import:unconfirmed",
      }),
    ],
    run: async (input, context) => {
      const prepared = await prepareImport(setup, input["--file"]);
      if (!prepared.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: prepared.causeCode },
          portalRefusalRecord(prepared.message, prepared.repairAction),
        );
      }
      const { origin, session } = prepared;
      const stored = await recordSessionAdapter({
        command: identity,
        origin,
        session,
        facts: { portalOrigin: origin.value },
        state: setup.state,
        stateCapability: context.state,
        sessionAdapter: setup.sessionAdapter,
        programs: context.programs,
      });
      if (stored.kind === "refused") {
        const repairAction =
          stored.causeCode === "DOMAIN_COMPASS_HELD"
            ? importHeldRepairText
            : stored.causeCode === "DOMAIN_COMPASS_UNRESOLVED"
              ? portalRefusalText
              : stateUnavailableRepairText;
        return context.result(
          { commandIdentity: identity, causeCode: stored.causeCode },
          portalRefusalRecord(
            `Session was not stored: ${stored.reason}.`,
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
              `Session storage could not be confirmed for ${origin.value}.`,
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
          message: `Stored Session in Keychain for ${origin.value}.`,
          data: { portalOrigin: origin.value, stored: true },
          transaction: stored.proof,
        },
      );
    },
  });
}

export function buildSessionCommands(setup: SessionCommandsSetup) {
  return [
    buildStatusCommand(setup),
    buildImportCommand(setup),
    buildSessionCheckCommand(setup.state, setup.stateFolder),
  ] as const;
}
