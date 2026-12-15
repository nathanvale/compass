import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedPath, commonCauses } from "agent-cli-kernel";
import { command, contractFor } from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import { stateAddon } from "agent-cli-kernel/addons/state";
import { buildAlertCommands } from "./alert-commands.ts";
import type { AttachmentAdapter } from "./attachment-adapter.ts";
import { attachmentAdapter } from "./attachment-adapter.ts";
import { buildAttachmentCommands } from "./attachment-commands.ts";
import { buildFeedCommands } from "./feed-commands.ts";
import { buildFeedDownloadCommand } from "./feed-download.ts";
import { buildFeedExportCommand } from "./feed-export-command.ts";
import { buildCliHelp } from "./cli-help.ts";
import type { PortalAdapter } from "./portal-adapter.ts";
import { portalAdapter } from "./portal-adapter.ts";
import {
  noActionRecord,
  noActionRequest,
  portalRefusalMap,
} from "./portal-refusal.ts";
import type { RuleCheck } from "./rules.ts";
import type {
  CredentialRefreshAdapter,
  PortalProbe,
  SessionAdapter,
} from "./session-adapter.ts";
import {
  credentialRefreshAdapter,
  platformSessionAdapter,
} from "./session-adapter.ts";
import { buildSessionCommands } from "./session-commands.ts";
import { buildSessionRefreshCommands } from "./session-refresh.ts";

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;

const status = command({
  identity: "compass.status",
  route: ["status"],
  summary: "Report that this command-line tool runs.",
  input: noActionRequest,
  capabilities: {},
  run: (_input, context) =>
    context.result(
      {
        commandIdentity: "compass.status",
        causeCode: succeeded,
      },
      {
        message: "The command-line tool runs.",
        data: { ready: true },
        effects: noActionRecord,
      },
    ),
});

export const commands = [status] as const;

type CliSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly probeSession: PortalProbe;
  readonly portal?: PortalAdapter;
  readonly attachments?: AttachmentAdapter;
  readonly readSessionInput?: (inputPath: string) => Promise<string>;
  readonly sessionAdapter?: SessionAdapter;
  readonly refreshAdapter?: CredentialRefreshAdapter;
  readonly securityExecutable?: string | null;
  readonly onePasswordExecutable?: string | null;
  readonly maxFeedPages?: number;
};

export function buildCli(options: CliSetup) {
  const state = stateAddon({
    root: options.stateFolder.ok
      ? options.stateFolder.value
      : join(tmpdir(), "compass-state-unavailable"),
    report: "compass.pending",
  });
  const executables: {
    security: ParsedPath | null;
    onePassword: ParsedPath | null;
  } = {
    security: null,
    onePassword: null,
  };
  const sessionAdapter =
    options.sessionAdapter ??
    platformSessionAdapter(() => executables.security);
  const refreshAdapter =
    options.refreshAdapter ??
    credentialRefreshAdapter(() => executables.onePassword);
  const [sessionStatus, sessionImport, pending] = buildSessionCommands({
    configFolder: options.configFolder,
    stateFolder: options.stateFolder,
    sessionAdapter,
    probeSession: options.probeSession,
    ...(options.readSessionInput === undefined
      ? {}
      : { readSessionInput: options.readSessionInput }),
    state,
  });
  const sessionRefresh = buildSessionRefreshCommands({
    configFolder: options.configFolder,
    stateFolder: options.stateFolder,
    sessionAdapter,
    refreshAdapter,
    probeSession: options.probeSession,
    state,
  });
  const portal = options.portal ?? portalAdapter({ fetchFn: fetch });
  const attachments =
    options.attachments ?? attachmentAdapter({ fetchFn: fetch });
  const portalReadSetup = {
    configFolder: options.configFolder,
    sessionAdapter,
    portal,
    ...(options.maxFeedPages === undefined
      ? {}
      : { maxFeedPages: options.maxFeedPages }),
  };
  const feedList = buildFeedCommands(portalReadSetup);
  const alertList = buildAlertCommands(portalReadSetup);
  const attachmentDownload = buildAttachmentCommands({
    configFolder: options.configFolder,
    stateFolder: options.stateFolder,
    sessionAdapter,
    attachments,
    state,
  });
  const feedDownload = buildFeedDownloadCommand({
    configFolder: options.configFolder,
    stateFolder: options.stateFolder,
    sessionAdapter,
    portal,
    attachments,
    state,
    ...(options.maxFeedPages === undefined
      ? {}
      : { maxFeedPages: options.maxFeedPages }),
  });
  const feedExport = buildFeedExportCommand({
    configFolder: options.configFolder,
    stateFolder: options.stateFolder,
    sessionAdapter,
    portal,
    attachments,
    state,
    ...(options.maxFeedPages === undefined
      ? {}
      : { maxFeedPages: options.maxFeedPages }),
  });
  const allCommands = [
    status,
    sessionStatus,
    sessionImport,
    sessionRefresh,
    pending,
    feedList,
    alertList,
    attachmentDownload,
    feedDownload,
    feedExport,
  ] as const;
  const contract = contractFor({
    cli: "compass",
    help: buildCliHelp("compass", { commands: allCommands }),
    commands: allCommands,
    causes: portalRefusalMap,
    state: state.descriptor,
    installedAddons: ["state", "programs"],
  });
  const rawSecurity =
    options.securityExecutable === undefined
      ? Bun.which("security")
      : options.securityExecutable;
  const rawOnePassword =
    options.onePasswordExecutable === undefined
      ? Bun.which("op")
      : options.onePasswordExecutable;
  executables.security =
    rawSecurity === null ? null : contract.boundary.path(rawSecurity);
  executables.onePassword =
    rawOnePassword === null ? null : contract.boundary.path(rawOnePassword);
  return {
    contract,
    setup: {
      addons: { programs: programsAddon() },
      emergencyRecord: state.emergencyRecord,
    },
  };
}
