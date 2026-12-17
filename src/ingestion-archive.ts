import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  buildArchiveFolder,
  checkArchivePath,
  readArchiveFingerprint,
  readArchiveJson,
  storeArchivePayload,
  writeArchiveJson,
} from "./ingestion-archive-store.ts";
import type {
  DeadLetterEntry,
  MailAttachmentSnapshotRecord,
  MailItemSnapshotRecord,
  PortalStubArchiveInput,
  PortalStubRecord,
} from "./ingestion-archive-records.ts";
import {
  buildPortalStubRecord,
  formatDeadLetterText,
  maxArchiveJsonBytes,
  readDeadLetters,
  readPortalStubs,
} from "./ingestion-archive-records.ts";
import type {
  ByteLimit,
  MailAttachmentKey,
  MailMessageId,
  SourceMessageId,
} from "./mail-config.ts";
import { ContentFingerprint } from "./mail-config.ts";
import {
  buildMailAttachmentSnapshotId,
  buildMailSnapshotId,
} from "./mail-locator.ts";
import { redactedMailText } from "./mail-policy.ts";
import type { RuleCheck } from "./rules.ts";
import { readRuleRecord } from "./rules.ts";

export type { DeadLetterEntry, PortalStubArchiveInput };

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

export type DeadLetterArchiveInput = {
  readonly key: string;
  readonly code: string;
  readonly reason: string;
  readonly sourceMessageId: SourceMessageId;
  readonly mailMessageId: MailMessageId | null;
  readonly from: string;
  readonly subject: string;
  readonly occurred: string;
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
  readonly storeMailBatch: (input: {
    readonly mailItems: readonly MailArchiveItemInput[];
    readonly portalStubs: readonly PortalStubArchiveInput[];
    readonly deadLetters: readonly DeadLetterArchiveInput[];
    readonly resolvedKeys: readonly string[];
    readonly recordedAt: string;
  }) => Promise<RuleCheck<StoreMailBatchOutcome>>;
  readonly listDeadLetters: () => Promise<
    RuleCheck<readonly DeadLetterEntry[]>
  >;
};

async function writeAttachmentSnapshots(options: {
  readonly item: MailArchiveItemInput;
  readonly blobsDir: string;
  readonly attachmentSnapshotsDir: string;
}): Promise<RuleCheck<readonly string[]>> {
  const paths: string[] = [];
  for (const attachment of options.item.attachments) {
    const blobPath = join(options.blobsDir, attachment.fingerprint.value);
    if (!(await checkArchivePath(blobPath))) {
      return {
        ok: false,
        reason: `Cannot write attachment snapshot before WORM CAS blob ${attachment.fingerprint.value} exists.`,
      };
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
    const snapPath = join(
      options.attachmentSnapshotsDir,
      `${buildMailAttachmentSnapshotId(options.item.mailMessageId, attachment.key)}.json`,
    );
    const written = await writeArchiveJson(snapPath, snapshot);
    if (!written.ok) return written;
    paths.push(written.value);
  }
  return { ok: true, value: paths };
}

async function writeAllMailSnapshots(options: {
  readonly mailItems: readonly MailArchiveItemInput[];
  readonly blobsDir: string;
  readonly mailSnapshotsDir: string;
  readonly attachmentSnapshotsDir: string;
}): Promise<
  RuleCheck<{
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
    const mailSnapPath = join(
      options.mailSnapshotsDir,
      `${buildMailSnapshotId(item.mailMessageId)}.json`,
    );
    const mailWritten = await writeArchiveJson(mailSnapPath, mailSnapshot);
    if (!mailWritten.ok) return mailWritten;
    mailSnapshotPaths.push(mailWritten.value);

    const attWritten = await writeAttachmentSnapshots({
      item,
      blobsDir: options.blobsDir,
      attachmentSnapshotsDir: options.attachmentSnapshotsDir,
    });
    if (!attWritten.ok) return attWritten;
    attachmentSnapshotPaths.push(...attWritten.value);
  }
  return {
    ok: true,
    value: { mailSnapshotPaths, attachmentSnapshotPaths },
  };
}

async function upsertPortalStubsIndex(
  stubsPath: string,
  incomingStubs: readonly PortalStubArchiveInput[],
): Promise<RuleCheck<number>> {
  const existing = await readPortalStubs(stubsPath);
  if (!existing.ok) return existing;
  const stubMap = new Map<string, PortalStubRecord>();
  for (const stub of existing.value) {
    stubMap.set(stub.stubId, stub);
  }
  for (const incoming of incomingStubs) {
    const record = buildPortalStubRecord(incoming);
    const prior = stubMap.get(record.stubId);
    if (prior !== undefined && prior.state.status === "resolved") continue;
    stubMap.set(record.stubId, record);
  }
  if (stubMap.size > 0 || incomingStubs.length > 0) {
    const written = await writeArchiveJson(stubsPath, {
      version: 1,
      stubs: [...stubMap.values()],
    });
    if (!written.ok) return written;
  }
  return { ok: true, value: stubMap.size };
}

async function upsertDeadLettersIndex(options: {
  readonly deadLetterPath: string;
  readonly deadLetters: readonly DeadLetterArchiveInput[];
  readonly resolvedKeys: readonly string[];
  readonly recordedAt: string;
}): Promise<
  RuleCheck<{
    readonly deadLetterCount: number;
    readonly newDeadLetterCount: number;
  }>
> {
  const existing = await readDeadLetters(options.deadLetterPath);
  if (!existing.ok) return existing;
  const dlqMap = new Map<string, DeadLetterEntry>();
  for (const entry of existing.value) {
    dlqMap.set(entry.key, entry);
  }
  const hadBefore = new Set(dlqMap.keys());
  for (const key of options.resolvedKeys) {
    dlqMap.delete(key);
  }
  let newDeadLetterCount = 0;
  for (const incoming of options.deadLetters) {
    if (!hadBefore.has(incoming.key)) newDeadLetterCount += 1;
    dlqMap.set(incoming.key, {
      key: incoming.key,
      code: incoming.code,
      reason: formatDeadLetterText(incoming.reason),
      sourceMessageId: incoming.sourceMessageId.value,
      mailMessageId: incoming.mailMessageId?.value ?? null,
      from: formatDeadLetterText(incoming.from),
      subject: formatDeadLetterText(incoming.subject),
      occurred: incoming.occurred,
      recordedAt: options.recordedAt,
    });
  }
  if (
    options.deadLetters.length > 0 ||
    options.resolvedKeys.some((key) => hadBefore.has(key))
  ) {
    const written = await writeArchiveJson(options.deadLetterPath, {
      version: 1,
      entries: [...dlqMap.values()],
    });
    if (!written.ok) return written;
  }
  return {
    ok: true,
    value: { deadLetterCount: dlqMap.size, newDeadLetterCount },
  };
}

export function buildIngestionArchive(options: {
  readonly outDir: string;
}): IngestionArchive {
  const { outDir } = options;
  const blobsDir = join(outDir, "blobs", "sha256");
  const stagingDir = join(outDir, ".staging");
  const mailSnapshotsDir = join(outDir, "snapshots", "mail");
  const attachmentSnapshotsDir = join(outDir, "snapshots", "mail-attachment");
  const stubsPath = join(outDir, "portal-stubs.json");
  const deadLetterPath = join(outDir, "dead-letter.json");

  return {
    hasArchivedAttachment: async (mailMessageId, key) => {
      const snapshotId = buildMailAttachmentSnapshotId(mailMessageId, key);
      const snapshotPath = join(attachmentSnapshotsDir, `${snapshotId}.json`);
      const loaded = await readArchiveJson(snapshotPath, maxArchiveJsonBytes);
      if (loaded.kind === "missing") {
        return { ok: true, value: { archived: false } };
      }
      if (loaded.kind === "error") {
        return { ok: false, reason: loaded.reason };
      }
      const fingerprintCheck = ContentFingerprint.parse(
        readRuleRecord(loaded.value, "fingerprint"),
      );
      const rawSize = readRuleRecord(loaded.value, "sizeBytes");
      const rawContentType = readRuleRecord(loaded.value, "contentType");
      const rawName = readRuleRecord(loaded.value, "name");
      if (
        !fingerprintCheck.ok ||
        typeof rawSize !== "number" ||
        typeof rawContentType !== "string" ||
        typeof rawName !== "string"
      ) {
        return { ok: true, value: { archived: false } };
      }
      const blobPath = join(blobsDir, fingerprintCheck.value.value);
      if (!(await checkArchivePath(blobPath))) {
        return { ok: true, value: { archived: false } };
      }
      return {
        ok: true,
        value: {
          archived: true,
          fingerprint: fingerprintCheck.value,
          sizeBytes: rawSize,
          contentType: rawContentType,
          name: rawName,
        },
      };
    },

    stageAttachmentDownload: async (input) => {
      const rootReady = await buildArchiveFolder(outDir);
      if (!rootReady.ok) {
        return { ok: false, kind: "archive-error", reason: rootReady.reason };
      }
      const stagingReady = await buildArchiveFolder(stagingDir);
      if (!stagingReady.ok) {
        return {
          ok: false,
          kind: "archive-error",
          reason: stagingReady.reason,
        };
      }
      const stagingPath = join(stagingDir, `stage-${randomUUID()}.tmp`);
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
          blobsDir,
          stagingPath,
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

    storeMailBatch: async (input) => {
      const rootReady = await buildArchiveFolder(outDir);
      if (!rootReady.ok) return rootReady;

      const snapshots = await writeAllMailSnapshots({
        mailItems: input.mailItems,
        blobsDir,
        mailSnapshotsDir,
        attachmentSnapshotsDir,
      });
      if (!snapshots.ok) return snapshots;

      const stubCount = await upsertPortalStubsIndex(
        stubsPath,
        input.portalStubs,
      );
      if (!stubCount.ok) return stubCount;

      const dlqResult = await upsertDeadLettersIndex({
        deadLetterPath,
        deadLetters: input.deadLetters,
        resolvedKeys: input.resolvedKeys,
        recordedAt: input.recordedAt,
      });
      if (!dlqResult.ok) return dlqResult;

      return {
        ok: true,
        value: {
          mailSnapshotPaths: snapshots.value.mailSnapshotPaths,
          attachmentSnapshotPaths: snapshots.value.attachmentSnapshotPaths,
          portalStubCount: stubCount.value,
          deadLetterCount: dlqResult.value.deadLetterCount,
          newDeadLetterCount: dlqResult.value.newDeadLetterCount,
        },
      };
    },

    listDeadLetters: async () => readDeadLetters(deadLetterPath),
  };
}
