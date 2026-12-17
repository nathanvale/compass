import { readAttachmentState } from "./attachment-path.ts";
import { writeBatchOutput } from "./feed-batch.ts";
import type { ExportSubject, ExportWindow, StoreEpoch } from "./feed-export.ts";
import { feedIngestionDeclarations } from "./feed-export.ts";
import type {
  DeadLetterArchiveInput,
  IngestionArchive,
  MailArchiveAttachmentInput,
  MailArchiveItemInput,
  PortalStubArchiveInput,
  StoreMailBatchOutcome,
} from "./ingestion-archive.ts";
import { checkArchivePath } from "./ingestion-archive-store.ts";
import type {
  MailAttachmentTarget,
  MailMessage,
  MailMessageRefusal,
  MailRefusalCode,
  MailSource,
} from "./mail-attachment.ts";
import type { ByteLimit, MailConfig } from "./mail-config.ts";
import type { MailBatchExportItem } from "./mail-locator.ts";
import {
  buildDeadLetterKey,
  buildMailAttachmentLocator,
  buildMailExportBatch,
} from "./mail-locator.ts";
import type { MailPolicyOutcome } from "./mail-policy.ts";
import { applyMailPolicy } from "./mail-policy.ts";

type PreBlobAbort = {
  readonly kind: "pre-blob";
  readonly causeCode: MailRefusalCode | "DOMAIN_COMPASS_STATE_UNAVAILABLE";
  readonly reason: string;
};

type PartialExportAbort = {
  readonly kind: "partial";
  readonly reason: string;
};

type ExportAbort = PreBlobAbort | PartialExportAbort;

type CandidateMailItem = Extract<
  MailPolicyOutcome,
  { readonly kind: "mail-item" }
>;

type ClassifiedMailWindow = {
  readonly droppedCount: number;
  readonly candidateMailItems: readonly CandidateMailItem[];
  readonly portalStubs: readonly PortalStubArchiveInput[];
  readonly deadLetters: DeadLetterArchiveInput[];
  readonly resolvedKeys: string[];
  readonly estimatedBatchCount: number;
};

type MailTransactionRecorder = {
  readonly record: <Value>(
    effect: "archive.blob.write" | "archive.commit" | "batch.write",
    operation: () => Promise<Value>,
    readBack: (value: Value) => Promise<boolean>,
  ) => Promise<Value>;
};

export type MailExportState = {
  abort: ExportAbort | null;
  commitSummary: StoreMailBatchOutcome | null;
  exportedCount: number;
};

export function applyMailWindowPolicy(input: {
  readonly messages: readonly MailMessage[];
  readonly failures: readonly MailMessageRefusal[];
  readonly mailConfig: MailConfig;
  readonly fallbackOccurred: string;
  readonly maxAttachmentBytes: number;
}): ClassifiedMailWindow {
  let droppedCount = 0;
  const candidateMailItems: CandidateMailItem[] = [];
  const portalStubs: PortalStubArchiveInput[] = [];
  const deadLetters: DeadLetterArchiveInput[] = [];
  const resolvedKeys: string[] = [];

  for (const failure of input.failures) {
    deadLetters.push({
      key: buildDeadLetterKey(
        input.mailConfig.provider.kind,
        failure.sourceMessageId.value,
        null,
      ),
      code: failure.code,
      reason: failure.reason,
      sourceMessageId: failure.sourceMessageId,
      mailMessageId: null,
      from: "",
      subject: "",
      occurred: input.fallbackOccurred,
    });
  }

  for (const message of input.messages) {
    const decision: MailPolicyOutcome = applyMailPolicy({
      message,
      mailConfig: input.mailConfig,
    });
    switch (decision.kind) {
      case "drop":
        droppedCount += 1;
        break;
      case "dead-letter":
        deadLetters.push({
          key: decision.deadLetterKey,
          code: decision.code,
          reason: decision.reason,
          sourceMessageId: decision.sourceMessageId,
          mailMessageId: decision.mailMessageId,
          from: decision.from,
          subject: decision.subject,
          occurred: decision.occurred,
        });
        break;
      case "portal-stub":
        portalStubs.push({
          stubId: decision.stubId,
          kind: "news-stub",
          feedItemId: decision.feedItemId,
          feedLocator: decision.feedLocator,
          title: decision.title,
          occurred: decision.occurred,
          mailMessageId: decision.mailMessageId,
          schoolId: decision.schoolId,
        });
        resolvedKeys.push(decision.mailMessageId.value);
        break;
      case "mail-item": {
        const oversized = decision.attachments.find(
          (att) => att.sizeBytes > input.maxAttachmentBytes,
        );
        if (oversized !== undefined) {
          deadLetters.push({
            key: decision.mailMessageId.value,
            code: "ATTACHMENT_TOO_LARGE",
            reason: `Attachment "${oversized.filename}" (${String(oversized.sizeBytes)} bytes) exceeds the 50 MiB pre-flight cap.`,
            sourceMessageId: message.sourceMessageId,
            mailMessageId: decision.mailMessageId,
            from: decision.from.value,
            subject: decision.subject,
            occurred: decision.occurred,
          });
          break;
        }
        candidateMailItems.push(decision);
        for (const download of decision.portalDownloads) {
          portalStubs.push({
            stubId: download.stubId,
            kind: "portal-download",
            downloadUuid: download.downloadUuid,
            name: download.name,
            parentMailLocator: download.parentMailLocator,
            occurred: download.occurred,
            mailMessageId: download.mailMessageId,
          });
        }
        break;
      }
      default: {
        const unhandled: never = decision;
        return unhandled;
      }
    }
  }

  const estimatedBatchCount = candidateMailItems.reduce(
    (sum, item) => sum + 1 + item.attachments.length,
    0,
  );
  return {
    droppedCount,
    candidateMailItems,
    portalStubs,
    deadLetters,
    resolvedKeys,
    estimatedBatchCount,
  };
}

async function verifyAllRegularPaths(
  paths: readonly string[],
): Promise<boolean> {
  for (const target of paths) {
    if (!(await checkArchivePath(target))) return false;
  }
  return true;
}

async function recordWrittenBlobs(
  transaction: MailTransactionRecorder,
  writtenBlobPaths: readonly string[],
): Promise<void> {
  await transaction.record(
    "archive.blob.write",
    () => Promise.resolve(writtenBlobPaths),
    (paths) => verifyAllRegularPaths(paths),
  );
}

function buildAbort(
  writtenBlobPaths: readonly string[],
  causeCode: MailRefusalCode | "DOMAIN_COMPASS_STATE_UNAVAILABLE",
  reason: string,
): ExportAbort {
  return writtenBlobPaths.length > 0
    ? { kind: "partial", reason }
    : { kind: "pre-blob", causeCode, reason };
}

type SingleAttachmentOutcome =
  | { readonly kind: "ok"; readonly archived: MailArchiveAttachmentInput }
  | { readonly kind: "poisoned" }
  | { readonly kind: "abort"; readonly abort: ExportAbort };

async function stageSingleAttachment(options: {
  readonly item: CandidateMailItem;
  readonly attachment: MailAttachmentTarget;
  readonly archive: IngestionArchive;
  readonly source: MailSource;
  readonly maxAttachmentBytes: ByteLimit;
  readonly signal: AbortSignal;
  readonly writtenBlobPaths: string[];
  readonly deadLetters: DeadLetterArchiveInput[];
}): Promise<SingleAttachmentOutcome> {
  const { item, attachment } = options;
  const claim = await options.archive.hasArchivedAttachment(
    item.mailMessageId,
    attachment.key,
  );
  if (!claim.ok) {
    return {
      kind: "abort",
      abort: buildAbort(
        options.writtenBlobPaths,
        "DOMAIN_COMPASS_STATE_UNAVAILABLE",
        claim.reason,
      ),
    };
  }
  if (claim.value.archived) {
    return {
      kind: "ok",
      archived: {
        key: attachment.key,
        locator: buildMailAttachmentLocator(item.mailMessageId, attachment.key),
        name: attachment.filename,
        contentType: attachment.contentType,
        sizeBytes: claim.value.sizeBytes,
        fingerprint: claim.value.fingerprint,
      },
    };
  }

  const staged = await options.archive.stageAttachmentDownload({
    maxBytes: options.maxAttachmentBytes,
    downloadToPath: async (stagingPath) => {
      const downloaded = await options.source.downloadAttachment({
        target: attachment,
        outputPath: stagingPath,
        maxBytes: options.maxAttachmentBytes,
        signal: options.signal,
      });
      return downloaded.ok ? { ok: true } : { ok: false, failure: downloaded };
    },
  });

  if (!staged.ok) {
    if (
      staged.kind === "download-failed" &&
      staged.failure.failureKind === "per-message-not-found"
    ) {
      options.deadLetters.push({
        key: item.mailMessageId.value,
        code: "ATTACHMENT_NOT_FOUND",
        reason: staged.failure.reason,
        sourceMessageId: attachment.sourceMessageId,
        mailMessageId: item.mailMessageId,
        from: item.from.value,
        subject: item.subject,
        occurred: item.occurred,
      });
      return { kind: "poisoned" };
    }
    const causeCode: MailRefusalCode | "DOMAIN_COMPASS_STATE_UNAVAILABLE" =
      staged.kind === "download-failed"
        ? staged.failure.causeCode
        : "DOMAIN_COMPASS_STATE_UNAVAILABLE";
    const reason =
      staged.kind === "download-failed" ? staged.failure.reason : staged.reason;
    return {
      kind: "abort",
      abort: buildAbort(options.writtenBlobPaths, causeCode, reason),
    };
  }

  if (staged.value.written) {
    options.writtenBlobPaths.push(staged.value.blobPath);
  }
  return {
    kind: "ok",
    archived: {
      key: attachment.key,
      locator: buildMailAttachmentLocator(item.mailMessageId, attachment.key),
      name: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: staged.value.bytes,
      fingerprint: staged.value.fingerprint,
    },
  };
}

type StageItemOutcome =
  | {
      readonly kind: "ok";
      readonly attachments: readonly MailArchiveAttachmentInput[];
    }
  | { readonly kind: "poisoned" }
  | { readonly kind: "abort"; readonly abort: ExportAbort };

async function stageOneMailItemAttachments(options: {
  readonly item: CandidateMailItem;
  readonly archive: IngestionArchive;
  readonly source: MailSource;
  readonly maxAttachmentBytes: ByteLimit;
  readonly signal: AbortSignal;
  readonly writtenBlobPaths: string[];
  readonly deadLetters: DeadLetterArchiveInput[];
}): Promise<StageItemOutcome> {
  const archivedAttachments: MailArchiveAttachmentInput[] = [];
  for (const attachment of options.item.attachments) {
    const result = await stageSingleAttachment({ ...options, attachment });
    if (result.kind !== "ok") return result;
    archivedAttachments.push(result.archived);
  }
  return { kind: "ok", attachments: archivedAttachments };
}

async function commitArchiveAndWriteBatch(options: {
  readonly transaction: MailTransactionRecorder;
  readonly archive: IngestionArchive;
  readonly classified: ClassifiedMailWindow;
  readonly archivedItems: readonly MailArchiveItemInput[];
  readonly batchExportItems: readonly MailBatchExportItem[];
  readonly writtenBlobPaths: readonly string[];
  readonly window: ExportWindow;
  readonly subject: ExportSubject;
  readonly storeEpoch: StoreEpoch | undefined;
  readonly itemLimit: number;
  readonly batchOut: string;
  readonly recordedAt: string;
  readonly stateBox: MailExportState;
}): Promise<void> {
  const batchCheck = buildMailExportBatch({
    items: options.batchExportItems,
    window: options.window,
    subject: options.subject,
    maxItems: options.itemLimit,
    declarations: feedIngestionDeclarations,
    ...(options.storeEpoch === undefined
      ? {}
      : { storeEpoch: options.storeEpoch }),
  });
  if (!batchCheck.ok) {
    options.stateBox.abort = buildAbort(
      options.writtenBlobPaths,
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      batchCheck.reason,
    );
    if (options.writtenBlobPaths.length > 0) {
      await recordWrittenBlobs(options.transaction, options.writtenBlobPaths);
    }
    return;
  }

  const committed = await options.archive.storeMailBatch({
    mailItems: options.archivedItems,
    portalStubs: options.classified.portalStubs,
    deadLetters: options.classified.deadLetters,
    resolvedKeys: options.classified.resolvedKeys,
    recordedAt: options.recordedAt,
  });
  if (!committed.ok) {
    options.stateBox.abort = buildAbort(
      options.writtenBlobPaths,
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      committed.reason,
    );
    if (options.writtenBlobPaths.length > 0) {
      await recordWrittenBlobs(options.transaction, options.writtenBlobPaths);
    }
    return;
  }

  options.stateBox.commitSummary = committed.value;
  options.stateBox.exportedCount = batchCheck.value.items.length;

  await recordWrittenBlobs(options.transaction, options.writtenBlobPaths);
  await options.transaction.record(
    "archive.commit",
    () => Promise.resolve(committed.value),
    (summary) =>
      verifyAllRegularPaths([
        ...summary.mailSnapshotPaths,
        ...summary.attachmentSnapshotPaths,
      ]),
  );

  const batchWrite = await writeBatchOutput(options.batchOut, batchCheck.value);
  if (!batchWrite.ok) {
    options.stateBox.abort = { kind: "partial", reason: batchWrite.reason };
    return;
  }
  await options.transaction.record(
    "batch.write",
    () => Promise.resolve(batchWrite),
    (written) =>
      Promise.resolve(written.ok && readAttachmentState(options.batchOut)),
  );
}

export async function runMailExport(options: {
  readonly transaction: MailTransactionRecorder;
  readonly classified: ClassifiedMailWindow;
  readonly archive: IngestionArchive;
  readonly source: MailSource;
  readonly maxAttachmentBytes: ByteLimit;
  readonly signal: AbortSignal;
  readonly window: ExportWindow;
  readonly subject: ExportSubject;
  readonly storeEpoch: StoreEpoch | undefined;
  readonly itemLimit: number;
  readonly batchOut: string;
  readonly recordedAt: string;
  readonly stateBox: MailExportState;
}): Promise<void> {
  const writtenBlobPaths: string[] = [];
  const archivedItems: MailArchiveItemInput[] = [];
  const batchExportItems: MailBatchExportItem[] = [];

  for (const item of options.classified.candidateMailItems) {
    const staged = await stageOneMailItemAttachments({
      item,
      archive: options.archive,
      source: options.source,
      maxAttachmentBytes: options.maxAttachmentBytes,
      signal: options.signal,
      writtenBlobPaths,
      deadLetters: options.classified.deadLetters,
    });
    if (staged.kind === "abort") {
      options.stateBox.abort = staged.abort;
      if (staged.abort.kind === "partial") {
        await recordWrittenBlobs(options.transaction, writtenBlobPaths);
      }
      return;
    }
    if (staged.kind === "poisoned") continue;

    archivedItems.push({
      mailMessageId: item.mailMessageId,
      locator: item.locator,
      occurred: item.occurred,
      from: item.from.value,
      subject: item.subject,
      bodyText: item.bodyText,
      schoolId: item.schoolId?.value ?? null,
      attachments: staged.attachments,
    });
    batchExportItems.push({
      mailMessageId: item.mailMessageId,
      occurred: item.occurred,
      attachmentKeys: staged.attachments.map((att) => att.key),
    });
    options.classified.resolvedKeys.push(item.mailMessageId.value);
  }

  await commitArchiveAndWriteBatch({
    ...options,
    archivedItems,
    batchExportItems,
    writtenBlobPaths,
  });
}
