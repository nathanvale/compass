import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type {
  AttachmentAdapter,
  AttachmentDownloadOutcome,
} from "../portal/attachment-adapter.ts";
import {
  checkAttachmentPath,
  readAttachmentState,
} from "../portal/attachment-path.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import { readPortalSession } from "./portal-config.ts";
import {
  buildPortalDownloadRules,
  formatPortalRefusalText,
  noActionRequest,
  portalReadRefusal,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
  portalStateRefusal,
  portalStateRequest,
} from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";
import { AttachmentId, DownloadPath } from "../portal/rules.ts";
import type { SessionAdapter } from "../session/rules.ts";

type AttachmentCommandsSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly attachments: AttachmentAdapter;
  readonly state: ReturnType<typeof stateAddon>;
};

const identity = "compass.attachment.download";
const completed = "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses;

const pathRefusedRepairText =
  "Pass a valid /Services/FileDownload/ Download path and a non-symlink output directory.";
const unavailableRepairText =
  "Retry compass attachment download once the Portal is reachable.";
const heldRepairText =
  "Wait for the active Portal operation to finish, then run compass attachment download again.";
const stateUnavailableRepairText =
  "Check the local state folder permissions and disk space, then retry.";
const partialDownloadRepairText =
  "Inspect the output folder and retry compass attachment download.";

type ValidatedAttachmentInput =
  | {
      readonly ok: true;
      readonly attachmentId: AttachmentId;
      readonly downloadPath: DownloadPath;
      readonly outputPath: string;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
        | "DOMAIN_COMPASS_PATH_REFUSED";
      readonly record: ReturnType<typeof portalRefusalRecord>;
    };

function validateAttachmentInput(
  stateFolder: RuleCheck<string>,
  input: {
    readonly "--attachment-id": number;
    readonly "--path": string;
    readonly "--out-dir": string;
    readonly "--name"?: string | undefined;
  },
): ValidatedAttachmentInput {
  if (!stateFolder.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      record: portalRefusalRecord(
        stateFolder.reason,
        stateUnavailableRepairText,
      ),
    };
  }
  const idResult = AttachmentId.parse(input["--attachment-id"]);
  if (!idResult.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(idResult.reason, pathRefusedRepairText),
    };
  }
  const pathResult = DownloadPath.parse(input["--path"]);
  if (!pathResult.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(pathResult.reason, pathRefusedRepairText),
    };
  }
  const pathCheck = checkAttachmentPath(
    input["--out-dir"],
    idResult.value,
    pathResult.value,
    input["--name"],
  );
  if (pathCheck.kind === "path-refused") {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(pathCheck.reason, pathRefusedRepairText),
    };
  }
  return {
    ok: true,
    attachmentId: idResult.value,
    downloadPath: pathResult.value,
    outputPath: pathCheck.outputPath,
  };
}

export function buildAttachmentCommands(setup: AttachmentCommandsSetup) {
  return changing({
    identity,
    route: ["attachment", "download"],
    group: "Attachments" satisfies CliHelpGroup,
    summary:
      "Download one Portal Attachment idempotently by ID and validated Download path.",
    input: {
      ...noActionRequest,
      options: [
        {
          name: "--attachment-id",
          aliases: [],
          summary: "Positive integer Attachment ID on the Portal.",
          required: true,
          repeatable: false,
          value: {
            kind: "integer",
            minimum: 1,
            maximum: 9_007_199_254_740_991,
          },
        },
        {
          name: "--path",
          aliases: [],
          summary:
            "Relative Portal Download path starting with /Services/FileDownload/.",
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
          name: "--out-dir",
          aliases: [],
          summary: "Destination directory for the downloaded Attachment.",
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
          name: "--name",
          aliases: [],
          summary:
            "Optional Attachment filename used for <attachmentId>-<safe-name>.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 255,
            choices: null,
            pattern: null,
          },
        },
      ],
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["attachment.write"],
    ifNoResult: setup.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_COMPASS_HELD",
    unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: completed,
        trigger:
          "The Attachment was downloaded atomically to disk or confirmed already present.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.attachment.download:completed",
      }),
      ...buildPortalDownloadRules({
        identity,
        pathRefusedTrigger:
          "The Download path, Attachment ID, or output directory failed path safety checks.",
        pathRefusedRepair: pathRefusedRepairText,
        unavailableRepair: unavailableRepairText,
        heldRepair: heldRepairText,
        partialTrigger: "The Attachment write could not be confirmed on disk.",
        partialReason: "The Attachment write could not be confirmed on disk.",
        partialRepair: partialDownloadRepairText,
      }),
    ],
    run: async (input, context) => {
      const validated = validateAttachmentInput(setup.stateFolder, input);
      if (!validated.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: validated.causeCode },
          validated.record,
        );
      }
      const loaded = await readPortalSession(setup, context.programs);
      if (!loaded.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: loaded.causeCode },
          loaded.record,
        );
      }

      const downloadBox: { current: AttachmentDownloadOutcome | null } = {
        current: null,
      };
      const outcome = await setup.state.transaction(
        context.state,
        portalStateRequest(
          identity,
          loaded.config.portalOrigin.value,
          validated.outputPath,
          {
            attachmentId: String(validated.attachmentId.value),
          },
        ),
        async (transaction) => {
          let writeRecorded = false;
          const downloaded = await setup.attachments.download({
            origin: loaded.config.portalOrigin,
            session: loaded.session,
            attachmentId: validated.attachmentId,
            downloadPath: validated.downloadPath,
            outputFolder: input["--out-dir"],
            ...(input["--name"] === undefined ? {} : { name: input["--name"] }),
            signal: context.signal,
            commitWrite: async (commit, outputPath) => {
              let confirmed = false;
              writeRecorded = true;
              await transaction.record(
                "attachment.write",
                () => {
                  commit();
                  return Promise.resolve(true);
                },
                (written) => {
                  confirmed = written && readAttachmentState(outputPath);
                  return Promise.resolve(confirmed);
                },
              );
              return confirmed;
            },
          });
          if (downloaded.kind === "already-present" && !writeRecorded) {
            await transaction.record(
              "attachment.write",
              () => Promise.resolve(true),
              () => Promise.resolve(readAttachmentState(downloaded.outputPath)),
            );
          }
          downloadBox.current = downloaded;
        },
      );

      if (outcome.kind !== "ran") {
        const refused = portalStateRefusal(
          outcome.kind,
          "Attachment was not downloaded",
          heldRepairText,
        );
        return context.result(
          { commandIdentity: identity, causeCode: refused.causeCode },
          refused.record,
        );
      }

      const result = downloadBox.current;
      if (result === null) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
          },
          portalRefusalRecord(
            "Attachment download did not produce a result.",
            stateUnavailableRepairText,
          ),
        );
      }
      if (result.kind === "already-present") {
        if (outcome.proof.transactionState !== "completed") {
          return context.result(
            {
              commandIdentity: identity,
              causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
            },
            {
              message: formatPortalRefusalText(
                `Attachment ${String(result.attachmentId)} presence could not be confirmed on disk.`,
                partialDownloadRepairText,
              ),
              data: null,
              transaction: outcome.proof,
            },
          );
        }
        return context.result(
          { commandIdentity: identity, causeCode: completed },
          {
            message: `Attachment ${String(result.attachmentId)} is already present at ${result.outputPath}.`,
            data: {
              status: "already-present",
              locator: result.locator,
              attachmentId: result.attachmentId,
              outputPath: result.outputPath,
            },
            transaction: outcome.proof,
          },
        );
      }
      if (result.kind === "downloaded") {
        if (outcome.proof.transactionState !== "completed") {
          return context.result(
            {
              commandIdentity: identity,
              causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
            },
            {
              message: formatPortalRefusalText(
                `Attachment ${String(result.attachmentId)} write could not be confirmed on disk.`,
                partialDownloadRepairText,
              ),
              data: null,
              transaction: outcome.proof,
            },
          );
        }
        return context.result(
          { commandIdentity: identity, causeCode: completed },
          {
            message: `Downloaded Attachment ${String(result.attachmentId)} to ${result.outputPath}.`,
            data: {
              status: "downloaded",
              locator: result.locator,
              attachmentId: result.attachmentId,
              outputPath: result.outputPath,
              sizeBytes: result.sizeBytes,
            },
            transaction: outcome.proof,
          },
        );
      }
      if (result.kind === "path-refused") {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
          },
          portalRefusalRecord(result.reason, pathRefusedRepairText),
        );
      }
      if (outcome.proof.transactionState === "unknown") {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          },
          {
            message: formatPortalRefusalText(
              result.kind === "unavailable"
                ? result.reason
                : "Attachment write state could not be confirmed.",
              partialDownloadRepairText,
            ),
            data: null,
            transaction: outcome.proof,
          },
        );
      }
      const refusal = portalReadRefusal(
        result,
        loaded.config,
        unavailableRepairText,
      );
      return context.result(
        { commandIdentity: identity, causeCode: refusal.causeCode },
        refusal.record,
      );
    },
  });
}
