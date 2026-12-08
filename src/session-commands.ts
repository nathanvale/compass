import type { commonCauses } from "agent-cli-kernel";
import { changing, command, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { readPortalConfigFolder } from "./portal-config.ts";
import {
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

type SessionCommandsSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly probeSession: PortalProbe;
  readonly readStdin: () => Promise<string>;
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
    };

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;
const preconditionUnmet =
  "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses;
const configRepairText =
  "Create portal.json with mode 0600 inside a 0700 config folder using a valid HTTPS portalOrigin.";
const configRepairGuidance = {
  next: { kind: "instruction", text: configRepairText },
} as const;

async function prepareImport(
  setup: SessionCommandsSetup,
): Promise<ImportPreparation> {
  if (!setup.stateFolder.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      message: setup.stateFolder.reason,
    };
  }
  const loaded = readPortalConfigFolder(setup.configFolder);
  if (!loaded.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
      message: loaded.reason,
    };
  }
  const rawCookie = await setup.readStdin();
  const parsedSession = RedactedSession.parse(rawCookie);
  if (!parsedSession.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_SESSION_INPUT_EMPTY",
      message: parsedSession.reason,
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
        repairAction:
          "Run compass session import to store a Session cookie in Keychain.",
        guidance: {
          next: {
            kind: "command",
            command: "compass.session.import",
            args: [],
          },
        },
        independentObservable: "compass.session.status:session-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
        trigger: "The stored Session cookie was rejected by the Portal.",
        repairAction:
          "Run compass session refresh to renew the expired Session.",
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
        commandIdentity: identity,
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        trigger: "The Portal could not be reached or returned a server error.",
        repairAction:
          "Retry compass session status once the Portal is reachable.",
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
          portalRefusalRecord(loaded.reason),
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
          ),
        );
      }
      const probe = await setup.probeSession(
        loaded.value.portalOrigin,
        session,
        context.signal,
      );
      if (probe.kind === "expired") {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
          },
          portalRefusalRecord(
            `Stored Session for ${loaded.value.portalOrigin.value} is expired.`,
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
            message: probe.reason,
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
    summary: "Read a Session cookie from stdin and store it in macOS Keychain.",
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
        trigger: "Stdin did not provide a valid Session cookie.",
        repairAction:
          "Pipe a non-empty Session cookie into compass session import on stdin.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Pipe a non-empty Session cookie into compass session import on stdin.",
          },
        },
        independentObservable: "compass.session.import:empty-stdin",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_HELD",
        trigger: "Another Session change for this Portal is already running.",
        repairAction:
          "Wait for the active Session operation to finish, then run compass session import again.",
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
        repairAction:
          "Check the local state folder permissions and disk space, then retry.",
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
    run: async (_input, context) => {
      const prepared = await prepareImport(setup);
      if (!prepared.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: prepared.causeCode },
          portalRefusalRecord(prepared.message),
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
        return context.result(
          { commandIdentity: identity, causeCode: stored.causeCode },
          portalRefusalRecord(`Session was not stored: ${stored.reason}.`),
        );
      }
      if (stored.kind === "unconfirmed") {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
          },
          {
            message: `Session storage could not be confirmed for ${origin.value}.`,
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

function buildPendingCommand(
  state: ReturnType<typeof stateAddon>,
  stateFolder: RuleCheck<string>,
) {
  const identity = "compass.pending";
  return command({
    identity,
    route: ["pending"],
    summary: "List unfinished changing operations recorded in local state.",
    input: noActionRequest,
    capabilities: {},
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: succeeded,
        trigger: "The local state journal was read.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect any unfinished operation before running a changing command for that Portal again.",
          },
        },
        independentObservable: "compass.pending:read",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: preconditionUnmet,
        trigger: "The local state journal is unreadable or corrupt.",
        repairAction:
          "Inspect the local state folder permissions and contents, then run compass pending again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Repair the local state folder, then run compass pending again.",
          },
        },
        independentObservable: "compass.pending:unreadable",
      }),
    ],
    run: async (_input, context) => {
      if (!stateFolder.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: preconditionUnmet },
          portalRefusalRecord(stateFolder.reason),
        );
      }
      const report = state.report();
      if (!report.ok && report.reason !== "missing") {
        return context.result(
          { commandIdentity: identity, causeCode: preconditionUnmet },
          portalRefusalRecord(`Local state journal is ${report.reason}.`),
        );
      }
      const unfinished: Array<{
        readonly operationId: string;
        readonly commandIdentity: string;
        readonly portalOrigin: string | null;
        readonly effects: readonly string[];
      }> = [];
      for (const entry of report.ok ? report.unfinished : []) {
        const record = await state.history(entry.operationId);
        if (!record.ok) {
          return context.result(
            { commandIdentity: identity, causeCode: preconditionUnmet },
            portalRefusalRecord(
              `Local state history for ${entry.operationId} is ${record.reason}.`,
            ),
          );
        }
        const key = record.history.scope.resources.find(
          (item) => item.resource === "portal",
        )?.keys[0];
        unfinished.push({
          operationId: entry.operationId,
          commandIdentity: entry.commandIdentity,
          portalOrigin: key?.startsWith("key:") ? key.slice(4) : null,
          effects: entry.effects,
        });
      }
      return context.result(
        { commandIdentity: identity, causeCode: succeeded },
        {
          message: `${String(unfinished.length)} unfinished operations.`,
          data: { unfinished },
          effects: noActionRecord,
        },
      );
    },
  });
}

export function buildSessionCommands(setup: SessionCommandsSetup) {
  return [
    buildStatusCommand(setup),
    buildImportCommand(setup),
    buildPendingCommand(setup.state, setup.stateFolder),
  ] as const;
}
