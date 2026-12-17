import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  buildArchiveFolder,
  checkArchiveFolderPath,
  checkArchivePathState,
  checkArchivePayload,
  readArchiveFingerprint,
  readArchiveJson,
  storeArchivePayload,
  writeArchiveJson,
} from "./ingestion-archive-store.ts";
import type {
  DeadLetterArchiveInput,
  DeadLetterEntry,
  MailAttachmentSnapshotRecord,
  MailItemSnapshotRecord,
  PortalStubArchiveInput,
} from "./ingestion-archive-records.ts";
import {
  maxArchiveJsonBytes,
  parseAttachmentSnapshot,
  readDeadLetters,
  readPortalStubs,
  writeDeadLetters,
  writePortalStubs,
} from "./ingestion-archive-records.ts";
import type {
  ByteLimit,
  ContentFingerprint,
  MailAttachmentKey,
  MailMessageId,
} from "./mail-config.ts";
import {
  buildMailAttachmentSnapshotId,
  buildMailSnapshotId,
} from "./mail-locator.ts";
import { redactedMailText } from "./mail-policy.ts";
import type { RuleCheck } from "./rules.ts";

export type { DeadLetterArchiveInput, DeadLetterEntry, PortalStubArchiveInput };

export type MailArchiveAttachmentInput = {
  readonly key: MailAttachmentKey;
  readonly locator: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fingerprint: ContentFingerprint;
};

export type MailArchiveItemInput = {
  readonly mailMessageId: MailMessageId;
  readonly locator: string;
  readonly occurred: string;
  readonly from: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly schoolId: string | null;
  readonly attachments: readonly MailArchiveAttachmentInput[];
};

type ArchivedAttachmentClaim =
  | {
      readonly archived: true;
      readonly fingerprint: ContentFingerprint;
      readonly sizeBytes: number;
      readonly contentType: string;
      readonly name: string;
    }
  | { readonly archived: false };

type StagedAttachmentOutcome = {
  readonly blobPath: string;
  readonly bytes: number;
  readonly fingerprint: ContentFingerprint;
  readonly written: boolean;
};

export type StoreMailBatchOutcome = {
  readonly mailSnapshotPaths: readonly string[];
  readonly attachmentSnapshotPaths: readonly string[];
  readonly portalStubCount: number;
  readonly deadLetterCount: number;
  readonly newDeadLetterCount: number;
};

type BatchWriteCheck<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly reason: string; readonly wroteAny: boolean };

type StoreMailBatchResult = BatchWriteCheck<StoreMailBatchOutcome>;

export type IngestionArchive = {
  readonly hasArchivedAttachment: (
    mailMessageId: MailMessageId,
    key: MailAttachmentKey,
  ) => Promise<RuleCheck<ArchivedAttachmentClaim>>;
  readonly stageAttachmentDownload: <Failure>(input: {
    readonly maxBytes: ByteLimit;
    readonly downloadToPath: (
      stagingPath: string,
    ) => Promise<
      { readonly ok: true } | { readonly ok: false; readonly failure: Failure }
    >;
  }) => Promise<
    | { readonly ok: true; readonly value: StagedAttachmentOutcome }
    | {
        readonly ok: false;
        readonly kind: "download-failed";
        readonly failure: Failure;
      }
    | {
        readonly ok: false;
        readonly kind: "archive-error";
        readonly reason: string;
      }
  >;
  readonly checkArchiveState: () => Promise<RuleCheck<true>>;
  readonly storeMailBatch: (input: {
    readonly mailItems: readonly MailArchiveItemInput[];
    readonly portalStubs: readonly PortalStubArchiveInput[];
    readonly deadLetters: readonly DeadLetterArchiveInput[];
    readonly resolvedKeys: readonly string[];
    readonly recordedAt: string;
  }) => Promise<StoreMailBatchResult>;
  readonly listDeadLetters: () => Promise<
    RuleCheck<readonly DeadLetterEntry[]>
  >;
};

const archiveFolders: readonly (readonly string[])[] = [
  ["snapshots", "mail"],
  ["snapshots", "mail-attachment"],
  ["blobs", "sha256"],
];

async function checkBlobPresent(
  blobsDir: string,
  fingerprint: ContentFingerprint,
): Promise<RuleCheck<true>> {
  const blobState = await checkArchivePathState(
    join(blobsDir, fingerprint.value),
  );
  if (blobState.kind === "file") return { ok: true, value: true };
  return {
    ok: false,
    reason:
      blobState.kind === "error"
        ? blobState.reason
        : `Cannot write attachment snapshot before WORM CAS blob ${fingerprint.value} exists.`,
  };
}

async function validateAttachmentBlobs(
  outDir: string,
  mailItems: readonly MailArchiveItemInput[],
): Promise<RuleCheck<string | null>> {
  const attachments = mailItems.flatMap((item) =>
    item.attachments.map((attachment) => ({ item, attachment })),
  );
  for (const { item, attachment } of attachments) {
    if (
      !Number.isSafeInteger(attachment.sizeBytes) ||
      attachment.sizeBytes < 0
    ) {
      return {
        ok: false,
        reason: `Attachment "${attachment.name}" on ${item.mailMessageId.value} has invalid sizeBytes (${String(attachment.sizeBytes)}).`,
      };
    }
  }
  if (attachments.length === 0) return { ok: true, value: null };
  const blobsDirCheck = await checkArchiveFolderPath(outDir, [
    "blobs",
    "sha256",
  ]);
  if (blobsDirCheck.kind !== "ok") {
    return {
      ok: false,
      reason:
        blobsDirCheck.kind === "error"
          ? blobsDirCheck.reason
          : "Cannot write attachment snapshot before WORM CAS blob directory exists.",
    };
  }
  for (const { attachment } of attachments) {
    const present = await checkBlobPresent(
      blobsDirCheck.path,
      attachment.fingerprint,
    );
    if (!present.ok) return present;
  }
  return { ok: true, value: blobsDirCheck.path };
}

async function writeAttachmentSnapshots(options: {
  readonly outDir: string;
  readonly item: MailArchiveItemInput;
  readonly blobsDir: string | null;
}): Promise<BatchWriteCheck<readonly string[]>> {
  if (options.item.attachments.length === 0) return { ok: true, value: [] };
  if (options.blobsDir === null) {
    return {
      ok: false,
      reason:
        "Cannot write attachment snapshot before WORM CAS blob directory exists.",
      wroteAny: false,
    };
  }
  const paths: string[] = [];
  for (const attachment of options.item.attachments) {
    const present = await checkBlobPresent(
      options.blobsDir,
      attachment.fingerprint,
    );
    if (!present.ok) {
      return { ok: false, reason: present.reason, wroteAny: paths.length > 0 };
    }
    const snapshot: MailAttachmentSnapshotRecord = {
      version: 1,
      kind: "mail-attachment",
      locator: attachment.locator,
      parentLocator: options.item.locator,
      mailMessageId: options.item.mailMessageId.value,
      attachmentKey: attachment.key,
      name: redactedMailText(attachment.name),
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      fingerprint: attachment.fingerprint.value,
      occurred: options.item.occurred,
    };
    const written = await writeArchiveJson({
      outDir: options.outDir,
      relativeSegments: ["snapshots", "mail-attachment"],
      fileName: `${buildMailAttachmentSnapshotId(options.item.mailMessageId, attachment.key)}.json`,
      payload: snapshot,
    });
    if (!written.ok) {
      return { ok: false, reason: written.reason, wroteAny: paths.length > 0 };
    }
    paths.push(written.value);
  }
  return { ok: true, value: paths };
}

async function writeAllMailSnapshots(options: {
  readonly outDir: string;
  readonly mailItems: readonly MailArchiveItemInput[];
  readonly blobsDir: string | null;
}): Promise<
  BatchWriteCheck<{
    readonly mailSnapshotPaths: readonly string[];
    readonly attachmentSnapshotPaths: readonly string[];
  }>
> {
  const mailSnapshotPaths: string[] = [];
  const attachmentSnapshotPaths: string[] = [];
  for (const item of options.mailItems) {
    const mailSnapshot: MailItemSnapshotRecord = {
      version: 1,
      kind: "mail-item",
      locator: item.locator,
      mailMessageId: item.mailMessageId.value,
      occurred: item.occurred,
      from: redactedMailText(item.from),
      subject: redactedMailText(item.subject),
      bodyText: redactedMailText(item.bodyText),
      schoolId: item.schoolId,
    };
    const mailWritten = await writeArchiveJson({
      outDir: options.outDir,
      relativeSegments: ["snapshots", "mail"],
      fileName: `${buildMailSnapshotId(item.mailMessageId)}.json`,
      payload: mailSnapshot,
    });
    if (!mailWritten.ok) {
      return {
        ok: false,
        reason: mailWritten.reason,
        wroteAny:
          mailSnapshotPaths.length > 0 || attachmentSnapshotPaths.length > 0,
      };
    }
    mailSnapshotPaths.push(mailWritten.value);
    const attWritten = await writeAttachmentSnapshots({
      outDir: options.outDir,
      item,
      blobsDir: options.blobsDir,
    });
    if (!attWritten.ok) {
      return { ok: false, reason: attWritten.reason, wroteAny: true };
    }
    attachmentSnapshotPaths.push(...attWritten.value);
  }
  return { ok: true, value: { mailSnapshotPaths, attachmentSnapshotPaths } };
}

export function buildIngestionArchive(options: {
  readonly outDir: string;
}): IngestionArchive {
  const { outDir } = options;
  const stubsPath = join(outDir, "portal-stubs.json");
  const deadLetterPath = join(outDir, "dead-letter.json");

  return {
    hasArchivedAttachment: async (mailMessageId, key) => {
      const snapshotDir = await checkArchiveFolderPath(outDir, [
        "snapshots",
        "mail-attachment",
      ]);
      if (snapshotDir.kind !== "ok") {
        return snapshotDir.kind === "missing"
          ? { ok: true, value: { archived: false } }
          : { ok: false, reason: snapshotDir.reason };
      }
      const snapshotPath = join(
        snapshotDir.path,
        `${buildMailAttachmentSnapshotId(mailMessageId, key)}.json`,
      );
      const loaded = await readArchiveJson(snapshotPath, maxArchiveJsonBytes);
      if (loaded.kind !== "found") {
        return loaded.kind === "missing"
          ? { ok: true, value: { archived: false } }
          : { ok: false, reason: loaded.reason };
      }
      const parsed = parseAttachmentSnapshot(
        loaded.value,
        mailMessageId,
        key,
        snapshotPath,
      );
      if (!parsed.ok) return parsed;
      const blobsDirCheck = await checkArchiveFolderPath(outDir, [
        "blobs",
        "sha256",
      ]);
      if (blobsDirCheck.kind !== "ok") {
        return blobsDirCheck.kind === "missing"
          ? { ok: true, value: { archived: false } }
          : { ok: false, reason: blobsDirCheck.reason };
      }
      const blobPath = join(blobsDirCheck.path, parsed.value.fingerprint.value);
      const blobState = await checkArchivePathState(blobPath);
      if (blobState.kind !== "file") {
        return blobState.kind === "missing"
          ? { ok: true, value: { archived: false } }
          : { ok: false, reason: blobState.reason };
      }
      const verified = await checkArchivePayload(
        blobPath,
        parsed.value.sizeBytes,
        parsed.value.fingerprint,
      );
      if (!verified.ok) return verified;
      return { ok: true, value: { archived: true, ...parsed.value } };
    },

    stageAttachmentDownload: async (input) => {
      const stagingReady = await buildArchiveFolder(outDir, [".staging"]);
      if (!stagingReady.ok) {
        return {
          ok: false,
          kind: "archive-error",
          reason: stagingReady.reason,
        };
      }
      const stagingPath = join(stagingReady.value, `stage-${randomUUID()}.tmp`);
      try {
        const downloaded = await input.downloadToPath(stagingPath);
        if (!downloaded.ok) {
          return {
            ok: false,
            kind: "download-failed",
            failure: downloaded.failure,
          };
        }
        const hashed = await readArchiveFingerprint(
          stagingPath,
          input.maxBytes.value,
        );
        if (!hashed.ok) {
          return { ok: false, kind: "archive-error", reason: hashed.reason };
        }
        const committed = await storeArchivePayload({
          outDir,
          stagingPath,
          expectedBytes: hashed.value.bytes,
          fingerprint: hashed.value.fingerprint,
        });
        if (!committed.ok) {
          return { ok: false, kind: "archive-error", reason: committed.reason };
        }
        return {
          ok: true,
          value: {
            blobPath: committed.value.blobPath,
            bytes: hashed.value.bytes,
            fingerprint: hashed.value.fingerprint,
            written: committed.value.written,
          },
        };
      } finally {
        await unlink(stagingPath).catch(() => undefined);
      }
    },

    checkArchiveState: async () => {
      const rootReady = await buildArchiveFolder(outDir);
      if (!rootReady.ok) return rootReady;
      for (const segments of archiveFolders) {
        const dirCheck = await checkArchiveFolderPath(outDir, segments);
        if (dirCheck.kind === "error") {
          return { ok: false, reason: dirCheck.reason };
        }
      }
      const existingStubs = await readPortalStubs(stubsPath);
      if (!existingStubs.ok) return existingStubs;
      const existingDeadLetters = await readDeadLetters(deadLetterPath);
      if (!existingDeadLetters.ok) return existingDeadLetters;
      return { ok: true, value: true };
    },

    storeMailBatch: async (input) => {
      const failBeforeWrite = (reason: string): StoreMailBatchResult => ({
        ok: false,
        reason,
        wroteAny: false,
      });
      const rootReady = await buildArchiveFolder(outDir);
      if (!rootReady.ok) return failBeforeWrite(rootReady.reason);
      const existingStubs = await readPortalStubs(stubsPath);
      if (!existingStubs.ok) return failBeforeWrite(existingStubs.reason);
      const existingDeadLetters = await readDeadLetters(deadLetterPath);
      if (!existingDeadLetters.ok) {
        return failBeforeWrite(existingDeadLetters.reason);
      }
      const attachmentsReady = await validateAttachmentBlobs(
        outDir,
        input.mailItems,
      );
      if (!attachmentsReady.ok) return failBeforeWrite(attachmentsReady.reason);

      const snapshots = await writeAllMailSnapshots({
        outDir,
        mailItems: input.mailItems,
        blobsDir: attachmentsReady.value,
      });
      if (!snapshots.ok) return snapshots;
      const wroteSnapshots =
        snapshots.value.mailSnapshotPaths.length > 0 ||
        snapshots.value.attachmentSnapshotPaths.length > 0;

      const stubResult = await writePortalStubs({
        outDir,
        existingStubs: existingStubs.value,
        incomingStubs: input.portalStubs,
      });
      if (!stubResult.ok) {
        return {
          ok: false,
          reason: stubResult.reason,
          wroteAny: wroteSnapshots,
        };
      }

      const dlqResult = await writeDeadLetters({
        outDir,
        existingEntries: existingDeadLetters.value,
        deadLetters: input.deadLetters,
        resolvedKeys: input.resolvedKeys,
        recordedAt: input.recordedAt,
      });
      if (!dlqResult.ok) {
        return {
          ok: false,
          reason: dlqResult.reason,
          wroteAny: wroteSnapshots || stubResult.value.wrote,
        };
      }

      return {
        ok: true,
        value: {
          mailSnapshotPaths: snapshots.value.mailSnapshotPaths,
          attachmentSnapshotPaths: snapshots.value.attachmentSnapshotPaths,
          portalStubCount: stubResult.value.count,
          deadLetterCount: dlqResult.value.deadLetterCount,
          newDeadLetterCount: dlqResult.value.newDeadLetterCount,
        },
      };
    },

    listDeadLetters: async () => readDeadLetters(deadLetterPath),
  };
}
