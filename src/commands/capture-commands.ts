import { lstatSync } from "node:fs";
import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { checkAttachmentFolder } from "../portal/attachment-path.ts";
import type { CaptureAddRequest } from "./capture-add.ts";
import { buildCaptureAddCommand } from "./capture-add.ts";
import { buildCaptureExportCommand } from "./capture-export.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import { IsoTimestamp } from "../feed/rules.ts";
import type { PortalStubEntry } from "../archive/ingestion-archive.ts";
import { buildIngestionArchive } from "../archive/ingestion-archive.ts";
import { readCauseCode } from "../portal/rules.ts";
import { PortalStubId } from "../mail/rules.ts";
import {
  noActionRecord,
  noActionRequest,
  portalActionStep,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
} from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

type CaptureCommandsSetup = {
  readonly stateFolder: RuleCheck<string>;
  readonly clock: () => number;
  readonly state: ReturnType<typeof stateAddon>;
  readonly maxBatchItems?: number;
  readonly buildArchive?: typeof buildIngestionArchive;
};

const unchanged = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;
const controlCharacterPattern = /\p{Cc}/u;
const captureStubsIdentity = "compass.capture.stubs";
const stubsPathRepair =
  "Pass an existing non-symlink Ingestion archive directory to --out-dir.";
const stubsReadRepair =
  "Inspect portal-stubs.json permissions and integrity inside --out-dir, then retry.";

function parseCaptureAddRequest(input: {
  readonly "--stub-id"?: string | undefined;
  readonly "--title"?: string | undefined;
  readonly "--occurred"?: string | undefined;
}): RuleCheck<CaptureAddRequest> {
  const rawStubId = input["--stub-id"];
  const rawTitle = input["--title"];
  const rawOccurred = input["--occurred"];
  const hasStubId = rawStubId !== undefined;
  const hasTitle = rawTitle !== undefined;
  const hasOccurred = rawOccurred !== undefined;

  if (hasStubId && (hasTitle || hasOccurred)) {
    return {
      ok: false,
      reason:
        "Pass either --stub-id OR --title with --occurred, never combine --stub-id with --title or --occurred.",
    };
  }
  if (!hasStubId && !hasTitle && !hasOccurred) {
    return {
      ok: false,
      reason:
        "Specify either --stub-id <id> to resolve a Portal stub or --title <title> --occurred <iso> for a standalone Captured item.",
    };
  }
  if (hasStubId) {
    const parsedStub = PortalStubId.parse(rawStubId);
    if (!parsedStub.ok) {
      return { ok: false, reason: `--stub-id: ${parsedStub.reason}` };
    }
    return {
      ok: true,
      value: { kind: "resolve-stub", stubId: parsedStub.value },
    };
  }
  if (!hasTitle || !hasOccurred) {
    return {
      ok: false,
      reason:
        "Standalone capture requires both --title <title> and --occurred <iso>.",
    };
  }
  const trimmedTitle = rawTitle.trim();
  if (trimmedTitle.length === 0 || controlCharacterPattern.test(trimmedTitle)) {
    return {
      ok: false,
      reason: "--title must be a non-empty string without control characters.",
    };
  }
  const occurredCheck = IsoTimestamp.parse(rawOccurred);
  if (!occurredCheck.ok) {
    return { ok: false, reason: `--occurred: ${occurredCheck.reason}` };
  }
  return {
    ok: true,
    value: {
      kind: "standalone",
      title: trimmedTitle,
      occurred: occurredCheck.value,
    },
  };
}

export function buildCaptureCommands(setup: CaptureCommandsSetup) {
  const captureStubs = command({
    identity: captureStubsIdentity,
    route: ["capture", "stubs"],
    group: "Capture" satisfies CliHelpGroup,
    summary:
      "List open or all Portal stubs from the local Ingestion archive without mutating disk.",
    input: {
      ...noActionRequest,
      options: [
        {
          name: "--out-dir",
          aliases: [],
          summary:
            "Ingestion archive root directory containing portal-stubs.json.",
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
        {
          name: "--all",
          aliases: [],
          summary: "Include resolved Portal stubs in addition to open stubs.",
          required: false,
          repeatable: false,
          value: null,
        },
      ],
    },
    capabilities: {},
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: captureStubsIdentity,
        causeCode: unchanged,
        trigger: "Portal stubs were read from the local Ingestion archive.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: `${captureStubsIdentity}:listed`,
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: captureStubsIdentity,
        causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
        trigger: "The --out-dir path is missing, invalid, or a symlink.",
        repairAction: stubsPathRepair,
        guidance: {
          next: { kind: "instruction", text: stubsPathRepair },
        },
        independentObservable: `${captureStubsIdentity}:path-refused`,
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: captureStubsIdentity,
        causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
        trigger: "portal-stubs.json is a symlink, unreadable, or malformed.",
        repairAction: stubsReadRepair,
        guidance: {
          handoff: {
            owner: "human",
            reason: "portal-stubs.json could not be read safely.",
            inspect: [portalActionStep],
          },
        },
        independentObservable: `${captureStubsIdentity}:archive-unreadable`,
      }),
    ],
    run: async (input, context) => {
      const folderCheck = checkAttachmentFolder(input["--out-dir"]);
      if (!folderCheck.ok) {
        return context.result(
          {
            commandIdentity: captureStubsIdentity,
            causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
          },
          portalRefusalRecord(folderCheck.reason, stubsPathRepair),
        );
      }
      try {
        const dirStat = lstatSync(folderCheck.value);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          return context.result(
            {
              commandIdentity: captureStubsIdentity,
              causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
            },
            portalRefusalRecord(
              `Archive directory ${folderCheck.value} is not a real directory.`,
              stubsPathRepair,
            ),
          );
        }
      } catch (error) {
        const code = readCauseCode(error);
        const reason =
          code === "ENOENT"
            ? `Archive directory ${folderCheck.value} does not exist.`
            : `Could not inspect archive directory ${folderCheck.value} (${code}).`;
        return context.result(
          {
            commandIdentity: captureStubsIdentity,
            causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
          },
          portalRefusalRecord(reason, stubsPathRepair),
        );
      }
      const filter: "open-only" | "all" =
        input["--all"] === true ? "all" : "open-only";
      const archive = buildIngestionArchive({ outDir: folderCheck.value });
      const stubs: RuleCheck<readonly PortalStubEntry[]> =
        await archive.listStubs({ filter });
      if (!stubs.ok) {
        return context.result(
          {
            commandIdentity: captureStubsIdentity,
            causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
          },
          portalRefusalRecord(stubs.reason, stubsReadRepair),
        );
      }
      return context.result(
        { commandIdentity: captureStubsIdentity, causeCode: unchanged },
        {
          message: `Found ${String(stubs.value.length)} Portal stubs (${filter}) in ${folderCheck.value}.`,
          data: {
            outDir: folderCheck.value,
            filter,
            stubs: stubs.value,
          },
          effects: noActionRecord,
        },
      );
    },
  });

  const captureAdd = buildCaptureAddCommand({
    stateFolder: setup.stateFolder,
    clock: setup.clock,
    state: setup.state,
    parseRequest: parseCaptureAddRequest,
    ...(setup.buildArchive === undefined
      ? {}
      : { buildArchive: setup.buildArchive }),
  });

  const captureExport = buildCaptureExportCommand({
    stateFolder: setup.stateFolder,
    state: setup.state,
    ...(setup.maxBatchItems === undefined
      ? {}
      : { maxBatchItems: setup.maxBatchItems }),
  });

  return [captureStubs, captureAdd, captureExport] as const;
}
