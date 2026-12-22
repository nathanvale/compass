import type { ParsedPath, ProgramsCapability } from "agent-cli-kernel";
import { changing } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { CliHelpGroup } from "./cli-help.ts";
import { feedExportOptions } from "../portal/feed-batch.ts";
import { parseExportInputs } from "./feed-export-input.ts";
import type { IngestionArchive } from "../archive/ingestion-archive.ts";
import { buildIngestionArchive } from "../archive/ingestion-archive.ts";
import type { MailSource } from "../mail/attachment.ts";
import type { MailConfig } from "../mail/rules.ts";
import { ByteLimit, EpochMs, readMailConfig } from "../mail/rules.ts";
import type { MailExportState } from "./mail-export-run.ts";
import { runMailExport } from "./mail-export-run.ts";
import type { LookAlikeSender, MailDropCode } from "../mail/policy.ts";
import { applyMailWindowPolicy } from "../mail/window.ts";
import {
  buildMailExportRules,
  mailExportCompleted,
  mailExportIdentity,
  mailExportRefusalResponse,
  mailExportRepairs,
} from "../mail/export-rules.ts";
import { maxMailBatchItems } from "../mail/locator/rules.ts";
import { buildMailSource } from "../mail/source.ts";
import { readConfigJson } from "./portal-config.ts";
import {
  formatPortalRefusalText,
  noActionRequest,
  portalRefusalRecord,
  portalStateRefusal,
} from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

type MailExportSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly stateFolder: RuleCheck<string>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly clock: () => number;
  readonly gogExecutable: () => ParsedPath | null;
  readonly mailSource?: (config: MailConfig) => MailSource;
  readonly state: ReturnType<typeof stateAddon>;
  readonly maxBatchItems?: number;
};

const maxAttachmentBytesValue = 50 * 1024 * 1024;

const mailExportOptions = feedExportOptions.map((option) =>
  option.name === "--out-dir"
    ? {
        ...option,
        summary:
          "Unified Ingestion archive root directory for WORM CAS blobs, snapshots, Portal stubs, and Dead letters.",
      }
    : option,
);

function loadMailConfigForExport(
  configFolder: RuleCheck<string>,
): RuleCheck<MailConfig> {
  if (!configFolder.ok) return configFolder;
  const rawConfig = readConfigJson(configFolder.value, "mail.json");
  if (!rawConfig.ok) return rawConfig;
  return readMailConfig(rawConfig.value);
}

async function readAndClassifyWindow(options: {
  readonly setup: MailExportSetup;
  readonly mailConfig: MailConfig;
  readonly programs: ProgramsCapability;
  readonly effectiveSinceMs: number;
  readonly untilMs: number;
  readonly fallbackOccurred: string;
  readonly signal: AbortSignal;
}) {
  const source =
    options.setup.mailSource?.(options.mailConfig) ??
    buildMailSource({
      config: options.mailConfig,
      environment: options.setup.environment,
      clock: options.setup.clock,
      programs: options.programs,
      gogExecutable: options.setup.gogExecutable(),
    });
  const effectiveSinceCheck = EpochMs.parse(options.effectiveSinceMs);
  const untilCheck = EpochMs.parse(options.untilMs);
  if (!effectiveSinceCheck.ok || !untilCheck.ok) {
    return {
      ok: false as const,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID" as const,
      record: portalRefusalRecord(
        "Derived window bounds are outside EpochMs range.",
        mailExportRepairs.windowInvalid,
      ),
    };
  }
  const fetched = await source.readWindow({
    window: {
      effectiveSinceMs: effectiveSinceCheck.value,
      untilMs: untilCheck.value,
    },
    signal: options.signal,
  });
  if (!fetched.ok) {
    if (fetched.causeCode === "DOMAIN_COMPASS_WINDOW_TRUNCATED") {
      return {
        ok: false as const,
        causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED" as const,
        record: portalRefusalRecord(
          fetched.reason,
          mailExportRepairs.windowTruncated,
        ),
      };
    }
    const refused = mailExportRefusalResponse(
      fetched.causeCode,
      fetched.reason,
    );
    return { ok: false as const, ...refused };
  }
  const classified = applyMailWindowPolicy({
    messages: fetched.messages,
    failures: fetched.failures,
    mailConfig: options.mailConfig,
    fallbackOccurred: options.fallbackOccurred,
    maxAttachmentBytes: maxAttachmentBytesValue,
  });
  const itemLimit = options.setup.maxBatchItems ?? maxMailBatchItems;
  if (classified.estimatedBatchCount > itemLimit) {
    return {
      ok: false as const,
      causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED" as const,
      record: portalRefusalRecord(
        `Mail export matched ${String(classified.estimatedBatchCount)} BatchV1 items, exceeding the limit of ${String(itemLimit)}.`,
        mailExportRepairs.windowTruncated,
      ),
    };
  }
  return { ok: true as const, source, classified, itemLimit };
}

function buildPartialExportResult(
  reason: string,
  transactionState: string,
): {
  readonly causeCode:
    | "DOMAIN_COMPASS_PARTIAL_DOWNLOAD"
    | "DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT";
  readonly message: string;
} {
  const isUnknown = transactionState === "unknown";
  return {
    causeCode: isUnknown
      ? "DOMAIN_COMPASS_PARTIAL_DOWNLOAD"
      : "DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT",
    message: formatPortalRefusalText(
      reason,
      isUnknown
        ? mailExportRepairs.partialExportUnknown
        : mailExportRepairs.partialExport,
    ),
  };
}

function formatMailExportMessage(input: {
  readonly exportedCount: number;
  readonly droppedCount: number;
  readonly droppedByCode: Readonly<Partial<Record<MailDropCode, number>>>;
  readonly lookAlikeSenders: readonly LookAlikeSender[];
  readonly portalStubCount: number;
  readonly deadLetterCount: number;
  readonly batchOut: string;
}): string {
  const dropBreakdown = Object.entries(input.droppedByCode)
    .map(([code, count]) => `${code}=${String(count)}`)
    .join(", ");
  const droppedText =
    dropBreakdown.length > 0
      ? `${String(input.droppedCount)} dropped [${dropBreakdown}]`
      : `${String(input.droppedCount)} dropped`;
  const lines = [
    `Exported ${String(input.exportedCount)} BatchV1 items (${droppedText}, ${String(input.portalStubCount)} Portal stubs, ${String(input.deadLetterCount)} Dead letters) to ${input.batchOut}.`,
  ];
  for (const lookAlike of input.lookAlikeSenders) {
    lines.push(
      `Look-alike sender: ${lookAlike.senderDomain} resembles ${lookAlike.resembledDomain} (message ${lookAlike.messageRef}).`,
      `Repair: ${lookAlike.repairAction}`,
    );
  }
  return lines.join("\n");
}

export function buildMailExportCommand(setup: MailExportSetup) {
  return changing({
    identity: mailExportIdentity,
    route: ["mail", "export"],
    group: "Mail" satisfies CliHelpGroup,
    summary:
      "Export Mail items and Mail attachments into the Ingestion archive and write an agent-wiki-core BatchV1 JSON file.",
    input: {
      ...noActionRequest,
      options: [...mailExportOptions],
      constraints: [{ kind: "exclusive", members: ["--record", "--party"] }],
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["archive.blob.write", "archive.commit", "batch.write"],
    ifNoResult: setup.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_COMPASS_HELD",
    unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
    stations: buildMailExportRules(),
    run: async (input, context) => {
      const parsed = parseExportInputs(
        input,
        setup.stateFolder,
        mailExportRepairs,
      );
      if (!parsed.ok) {
        return context.result(
          { commandIdentity: mailExportIdentity, causeCode: parsed.causeCode },
          parsed.record,
        );
      }
      const configCheck = loadMailConfigForExport(setup.configFolder);
      if (!configCheck.ok) {
        return context.result(
          {
            commandIdentity: mailExportIdentity,
            causeCode: "DOMAIN_COMPASS_MAIL_CONFIG_MISSING",
          },
          portalRefusalRecord(configCheck.reason, mailExportRepairs.mailConfig),
        );
      }
      const prepared = await readAndClassifyWindow({
        setup,
        mailConfig: configCheck.value,
        programs: context.programs,
        effectiveSinceMs: parsed.window.effectiveSince.epochMs,
        untilMs: parsed.window.until.epochMs,
        fallbackOccurred: parsed.window.effectiveSince.value,
        signal: context.signal,
      });
      if (!prepared.ok) {
        return context.result(
          {
            commandIdentity: mailExportIdentity,
            causeCode: prepared.causeCode,
          },
          prepared.record,
        );
      }

      const maxAttachmentBytes = ByteLimit.parse(maxAttachmentBytesValue);
      if (!maxAttachmentBytes.ok) throw new Error(maxAttachmentBytes.reason);

      const archive: IngestionArchive = buildIngestionArchive({
        outDir: parsed.outDir,
      });
      const stateBox: MailExportState = {
        abort: null,
        commitSummary: null,
        exportedCount: 0,
      };
      const outcome = await setup.state.transaction(
        context.state,
        {
          command: mailExportIdentity,
          scope: {
            resources: [{ resource: "ingestion-archive", path: parsed.outDir }],
          },
          facts: {
            outDir: parsed.outDir,
            batchOut: parsed.batchOut,
            providerKind: configCheck.value.provider.kind,
          },
          supersedeUnresolved: true,
        },
        (transaction) =>
          runMailExport({
            transaction,
            classified: prepared.classified,
            archive,
            source: prepared.source,
            maxAttachmentBytes: maxAttachmentBytes.value,
            signal: context.signal,
            window: parsed.window,
            subject: parsed.subject,
            storeEpoch: parsed.storeEpoch,
            itemLimit: prepared.itemLimit,
            batchOut: parsed.batchOut,
            recordedAt: new Date(setup.clock()).toISOString(),
            stateBox,
          }),
      );

      if (outcome.kind !== "ran") {
        const refused = portalStateRefusal(
          outcome.kind,
          "Mail export was not written",
          mailExportRepairs.held,
        );
        return context.result(
          { commandIdentity: mailExportIdentity, causeCode: refused.causeCode },
          refused.record,
        );
      }
      if (stateBox.abort !== null) {
        if (stateBox.abort.kind === "pre-blob") {
          const refused = mailExportRefusalResponse(
            stateBox.abort.causeCode,
            stateBox.abort.reason,
          );
          return context.result(
            {
              commandIdentity: mailExportIdentity,
              causeCode: refused.causeCode,
            },
            refused.record,
          );
        }
        const partial = buildPartialExportResult(
          stateBox.abort.reason,
          outcome.proof.transactionState,
        );
        return context.result(
          {
            commandIdentity: mailExportIdentity,
            causeCode: partial.causeCode,
          },
          {
            message: partial.message,
            data: null,
            transaction: outcome.proof,
          },
        );
      }
      if (
        stateBox.commitSummary === null ||
        outcome.proof.transactionState !== "completed"
      ) {
        if (
          outcome.proof.transactionState === "partially-completed" ||
          outcome.proof.transactionState === "unknown"
        ) {
          const partial = buildPartialExportResult(
            "Mail export completion could not be confirmed on disk.",
            outcome.proof.transactionState,
          );
          return context.result(
            {
              commandIdentity: mailExportIdentity,
              causeCode: partial.causeCode,
            },
            {
              message: partial.message,
              data: null,
              transaction: outcome.proof,
            },
          );
        }
        return context.result(
          {
            commandIdentity: mailExportIdentity,
            causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
          },
          portalRefusalRecord(
            "Mail export completion could not be confirmed on disk.",
            mailExportRepairs.partialExportUnknown,
          ),
        );
      }

      return context.result(
        { commandIdentity: mailExportIdentity, causeCode: mailExportCompleted },
        {
          message: formatMailExportMessage({
            exportedCount: stateBox.exportedCount,
            droppedCount: prepared.classified.droppedCount,
            droppedByCode: prepared.classified.droppedByCode,
            lookAlikeSenders: prepared.classified.lookAlikeSenders,
            portalStubCount: stateBox.commitSummary.portalStubCount,
            deadLetterCount: stateBox.commitSummary.deadLetterCount,
            batchOut: parsed.batchOut,
          }),
          data: {
            outDir: parsed.outDir,
            batchOut: parsed.batchOut,
            window: {
              since: parsed.window.since.value,
              effectiveSince: parsed.window.effectiveSince.value,
              until: parsed.window.until.value,
              lookbackDays: parsed.window.lookbackDays.value,
            },
            exportedCount: stateBox.exportedCount,
            droppedCount: prepared.classified.droppedCount,
            droppedByCode: prepared.classified.droppedByCode,
            lookAlikeSenders: prepared.classified.lookAlikeSenders,
            portalStubCount: stateBox.commitSummary.portalStubCount,
            deadLetterCount: stateBox.commitSummary.deadLetterCount,
            newDeadLetterCount: stateBox.commitSummary.newDeadLetterCount,
          },
          transaction: outcome.proof,
        },
      );
    },
  });
}
