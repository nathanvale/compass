import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedPath, commonCauses } from "agent-cli-kernel";
import { command, contractFor } from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import { stateAddon } from "agent-cli-kernel/addons/state";
import { buildAlertCommands } from "./commands/alert-commands.ts";
import type { AttachmentAdapter } from "./portal/attachment-adapter.ts";
import { attachmentAdapter } from "./portal/attachment-adapter.ts";
import { buildAttachmentCommands } from "./commands/attachment-commands.ts";
import { buildCaptureCommands } from "./commands/capture-commands.ts";
import { buildFeedCommands } from "./commands/feed-commands.ts";
import { buildFeedDownloadCommand } from "./commands/feed-download.ts";
import { buildFeedExportCommand } from "./commands/feed-export-command.ts";
import type { buildIngestionArchive } from "./archive/ingestion-archive.ts";
import { buildMailCommands } from "./commands/mail-commands.ts";
import type { MailConfig } from "./mail/rules.ts";
import type { MailSource } from "./mail/source.ts";
import { buildCliHelp } from "./commands/cli-help.ts";
import type { PortalAdapter } from "./portal/adapter.ts";
import { portalAdapter } from "./portal/adapter.ts";
import {
  noActionRecord,
  noActionRequest,
  portalRefusalMap,
} from "./portal/refusal/rules.ts";
import type { RuleCheck } from "./portal/rules.ts";
import type { PortalProbe } from "./portal/session-probe.ts";
import type { CredentialRefreshAdapter } from "./session/adapter.ts";
import type { SessionAdapter } from "./session/rules.ts";
import {
  credentialRefreshAdapter,
  platformSessionAdapter,
} from "./session/adapter.ts";
import { buildSessionCommands } from "./commands/session-commands.ts";
import { buildSessionRefreshCommands } from "./commands/session-refresh.ts";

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
  readonly gogExecutable?: string | null;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly clock?: () => number;
  readonly mailSource?: (config: MailConfig) => MailSource;
  readonly maxFeedPages?: number;
  readonly maxBatchItems?: number;
  readonly buildArchive?: typeof buildIngestionArchive;
};

function resolveExecutablePath(
  override: string | null | undefined,
  binaryName: string,
  toPath: (raw: string) => ParsedPath,
): ParsedPath | null {
  const raw = override === undefined ? Bun.which(binaryName) : override;
  return raw === null ? null : toPath(raw);
}

function buildCaptureSetup(
  options: CliSetup,
  state: ReturnType<typeof stateAddon>,
) {
  return {
    stateFolder: options.stateFolder,
    clock: options.clock ?? (() => Date.now()),
    state,
    ...(options.maxBatchItems === undefined
      ? {}
      : { maxBatchItems: options.maxBatchItems }),
    ...(options.buildArchive === undefined
      ? {}
      : { buildArchive: options.buildArchive }),
  };
}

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
    gog: ParsedPath | null;
  } = {
    security: null,
    onePassword: null,
    gog: null,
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
  const [mailStatus, mailExport, mailDeadLetter] = buildMailCommands({
    configFolder: options.configFolder,
    stateFolder: options.stateFolder,
    environment: options.environment ?? process.env,
    clock: options.clock ?? (() => Date.now()),
    gogExecutable: () => executables.gog,
    state,
    ...(options.mailSource === undefined
      ? {}
      : { mailSource: options.mailSource }),
    ...(options.maxBatchItems === undefined
      ? {}
      : { maxBatchItems: options.maxBatchItems }),
  });
  const [captureStubs, captureAdd, captureExport] = buildCaptureCommands(
    buildCaptureSetup(options, state),
  );
  const allCommands = [
    status,
    mailStatus,
    mailExport,
    mailDeadLetter,
    captureStubs,
    captureAdd,
    captureExport,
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
  executables.security = resolveExecutablePath(
    options.securityExecutable,
    "security",
    contract.boundary.path,
  );
  executables.onePassword = resolveExecutablePath(
    options.onePasswordExecutable,
    "op",
    contract.boundary.path,
  );
  executables.gog = resolveExecutablePath(
    options.gogExecutable,
    "gog",
    contract.boundary.path,
  );
  return {
    contract,
    setup: {
      addons: { programs: programsAddon() },
      emergencyRecord: state.emergencyRecord,
    },
  };
}
