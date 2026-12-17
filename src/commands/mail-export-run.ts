import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { dirname } from "node:path";
import {
  buildAttachmentFolder,
  readAttachmentState,
} from "../portal/attachment-path.ts";
import { writeBatchOutput } from "../portal/feed-batch.ts";
import type { ExportSubject, ExportWindow, StoreEpoch } from "../feed/rules.ts";
import { feedIngestionDeclarations } from "../feed/rules.ts";
import type {
  DeadLetterArchiveInput,
  IngestionArchive,
  MailArchiveAttachmentInput,
  MailArchiveItemInput,
  PortalStubArchiveInput,
  StoreMailBatchOutcome,
} from "../archive/ingestion-archive.ts";
import { checkArchivePath } from "../archive/ingestion-archive-store.ts";
import type {
  MailAttachmentTarget,
  MailRefusalCode,
  MailSource,
} from "../mail/attachment.ts";
import { readCauseCode } from "../portal/rules.ts";
import type { ByteLimit } from "../mail/rules.ts";
import type {
  MailBatchExportItem,
  ResolvedStubExportItem,
} from "../mail/locator/rules.ts";
import {
  buildDeadLetterKey,
  buildMailAttachmentLocator,
  buildMailExportBatch,
} from "../mail/locator/rules.ts";
import type { MailWindowItem, MailWindowPolicyResult } from "../mail/window.ts";

type PreBlobAbort = {
  readonly kind: "pre-blob";
  readonly causeCode:
    | MailRefusalCode
    | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
    | "DOMAIN_COMPASS_WINDOW_TRUNCATED";
  readonly reason: string;
};

type PartialExportAbort = {
  readonly kind: "partial";
  readonly reason: string;
};

type ExportAbort = PreBlobAbort | PartialExportAbort;

type MailTransactionRecorder = {
  readonly record: <Value>(
    effect: "archive.blob.write" | "archive.commit" | "batch.write",
    operation: () => Promise<Value>,
    readBack: (value: Value) => Promise<boolean>,
  ) => Promise<Value>;
  readonly notNeeded: (input: {
    readonly effect: "archive.blob.write" | "archive.commit" | "batch.write";
    readonly reason: string;
  }) => Promise<void>;
};

export type MailExportState = {
  abort: ExportAbort | null;
  commitSummary: StoreMailBatchOutcome | null;
  exportedCount: number;
};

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
  causeCode:
    | MailRefusalCode
    | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
    | "DOMAIN_COMPASS_WINDOW_TRUNCATED",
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
  readonly item: MailWindowItem;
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
  readonly item: MailWindowItem;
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

async function checkBatchOutputWritable(
  batchOut: string,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  const parentDir = dirname(batchOut);
  const folderReady = buildAttachmentFolder(parentDir);
  if (!folderReady.ok) return folderReady;
  try {
    await access(parentDir, fsConstants.W_OK);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `Batch output directory ${parentDir} is not writable (${readCauseCode(error)}).`,
    };
  }
}

async function commitArchiveAndWriteBatch(options: {
  readonly transaction: MailTransactionRecorder;
  readonly archive: IngestionArchive;
  readonly classified: MailWindowPolicyResult;
  readonly portalStubs: readonly PortalStubArchiveInput[];
  readonly resolvedStubs: readonly ResolvedStubExportItem[];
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
    resolvedStubs: options.resolvedStubs,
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
      batchCheck.truncated
        ? "DOMAIN_COMPASS_WINDOW_TRUNCATED"
        : "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      batchCheck.reason,
    );
    if (options.writtenBlobPaths.length > 0) {
      await recordWrittenBlobs(options.transaction, options.writtenBlobPaths);
    }
    return;
  }

  const archiveReady = await options.archive.checkArchiveState();
  if (!archiveReady.ok) {
    options.stateBox.abort = buildAbort(
      options.writtenBlobPaths,
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      archiveReady.reason,
    );
    if (options.writtenBlobPaths.length > 0) {
      await recordWrittenBlobs(options.transaction, options.writtenBlobPaths);
    }
    return;
  }

  if (options.writtenBlobPaths.length > 0) {
    await recordWrittenBlobs(options.transaction, options.writtenBlobPaths);
  } else {
    await options.transaction.notNeeded({
      effect: "archive.blob.write",
      reason: "No new WORM CAS blobs needed writing.",
    });
  }

  const committed = await options.transaction.record(
    "archive.commit",
    () =>
      options.archive.storeMailBatch({
        mailItems: options.archivedItems,
        portalStubs: options.portalStubs,
        deadLetters: options.classified.deadLetters,
        resolvedKeys: options.classified.resolvedKeys,
        recordedAt: options.recordedAt,
      }),
    async (result) =>
      result.ok &&
      (await verifyAllRegularPaths([
        ...result.value.mailSnapshotPaths,
        ...result.value.attachmentSnapshotPaths,
      ])),
  );
  if (!committed.ok) {
    options.stateBox.abort = { kind: "partial", reason: committed.reason };
    return;
  }

  options.stateBox.commitSummary = committed.value;
  options.stateBox.exportedCount = batchCheck.value.items.length;

  const writable = await checkBatchOutputWritable(options.batchOut);
  if (!writable.ok) {
    options.stateBox.abort = { kind: "partial", reason: writable.reason };
    return;
  }

  const batchWrite = await options.transaction.record(
    "batch.write",
    () => writeBatchOutput(options.batchOut, batchCheck.value),
    (written) =>
      Promise.resolve(written.ok && readAttachmentState(options.batchOut)),
  );
  if (!batchWrite.ok) {
    options.stateBox.abort = { kind: "partial", reason: batchWrite.reason };
  }
}

export async function runMailExport(options: {
  readonly transaction: MailTransactionRecorder;
  readonly classified: MailWindowPolicyResult;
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
  const resolvedStubsCheck = await options.archive.listResolvedStubsInWindow({
    effectiveSinceMs: options.window.effectiveSince.epochMs,
    untilMs: options.window.until.epochMs,
  });
  if (!resolvedStubsCheck.ok) {
    options.stateBox.abort = {
      kind: "pre-blob",
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      reason: resolvedStubsCheck.reason,
    };
    return;
  }
  const resolvedStubs = resolvedStubsCheck.value;
  if (
    options.classified.estimatedBatchCount + resolvedStubs.length >
    options.itemLimit
  ) {
    options.stateBox.abort = {
      kind: "pre-blob",
      causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
      reason: `Mail export matched ${String(options.classified.estimatedBatchCount + resolvedStubs.length)} BatchV1 items including resolved Portal stubs, exceeding the limit of ${String(options.itemLimit)}.`,
    };
    return;
  }

  const writtenBlobPaths: string[] = [];
  const archivedItems: MailArchiveItemInput[] = [];
  const batchExportItems: MailBatchExportItem[] = [];
  const committedPortalStubs: PortalStubArchiveInput[] = [
    ...options.classified.portalStubs,
  ];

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

    for (const download of item.portalDownloads) {
      committedPortalStubs.push({
        stubId: download.stubId,
        kind: "portal-download",
        downloadUuid: download.downloadUuid,
        name: download.name,
        parentMailLocator: download.parentMailLocator,
        occurred: download.occurred,
        mailMessageId: download.mailMessageId,
      });
    }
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
    options.classified.resolvedKeys.push(
      item.mailMessageId.value,
      buildDeadLetterKey(item.originKind, item.sourceMessageId.value, null),
    );
  }

  await commitArchiveAndWriteBatch({
    ...options,
    portalStubs: committedPortalStubs,
    resolvedStubs,
    archivedItems,
    batchExportItems,
    writtenBlobPaths,
  });
}
