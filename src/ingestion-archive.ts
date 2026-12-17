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
  DeadLetterArchiveInput,
  DeadLetterEntry,
  MailAttachmentSnapshotRecord,
  MailItemSnapshotRecord,
  PortalStubArchiveInput,
} from "./ingestion-archive-records.ts";
import {
  maxArchiveJsonBytes,
  readDeadLetters,
  readPortalStubs,
  writeDeadLetters,
  writePortalStubs,
} from "./ingestion-archive-records.ts";
import type {
  ByteLimit,
  MailAttachmentKey,
  MailMessageId,
} from "./mail-config.ts";
import { ContentFingerprint } from "./mail-config.ts";
import {
  buildMailAttachmentSnapshotId,
  buildMailSnapshotId,
} from "./mail-locator.ts";
import { redactedMailText } from "./mail-policy.ts";
import type { RuleCheck } from "./rules.ts";
import { readRuleRecord } from "./rules.ts";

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

type StoreMailBatchResult =
  | { readonly ok: true; readonly value: StoreMailBatchOutcome }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly wroteAny: boolean;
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

async function writeAttachmentSnapshots(options: {
  readonly outDir: string;
  readonly item: MailArchiveItemInput;
  readonly blobsDir: string;
}): Promise<
  | { readonly ok: true; readonly value: readonly string[] }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly wroteAny: boolean;
    }
> {
  const paths: string[] = [];
  for (const attachment of options.item.attachments) {
    const blobPath = join(options.blobsDir, attachment.fingerprint.value);
    if (!(await checkArchivePath(blobPath))) {
      return {
        ok: false,
        reason: `Cannot write attachment snapshot before WORM CAS blob ${attachment.fingerprint.value} exists.`,
        wroteAny: paths.length > 0,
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
  readonly blobsDir: string;
}): Promise<
  | {
      readonly ok: true;
      readonly value: {
        readonly mailSnapshotPaths: readonly string[];
        readonly attachmentSnapshotPaths: readonly string[];
      };
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly wroteAny: boolean;
    }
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
      return {
        ok: false,
        reason: attWritten.reason,
        wroteAny: true,
      };
    }
    attachmentSnapshotPaths.push(...attWritten.value);
  }
  return {
    ok: true,
    value: { mailSnapshotPaths, attachmentSnapshotPaths },
  };
}

export function buildIngestionArchive(options: {
  readonly outDir: string;
}): IngestionArchive {
  const { outDir } = options;
  const blobsDir = join(outDir, "blobs", "sha256");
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
        !Number.isSafeInteger(rawSize) ||
        rawSize < 0 ||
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
      const existingStubs = await readPortalStubs(stubsPath);
      if (!existingStubs.ok) return existingStubs;
      const existingDeadLetters = await readDeadLetters(deadLetterPath);
      if (!existingDeadLetters.ok) return existingDeadLetters;
      return { ok: true, value: true };
    },

    storeMailBatch: async (input) => {
      const rootReady = await buildArchiveFolder(outDir);
      if (!rootReady.ok) {
        return { ok: false, reason: rootReady.reason, wroteAny: false };
      }

      const existingStubs = await readPortalStubs(stubsPath);
      if (!existingStubs.ok) {
        return { ok: false, reason: existingStubs.reason, wroteAny: false };
      }

      const existingDeadLetters = await readDeadLetters(deadLetterPath);
      if (!existingDeadLetters.ok) {
        return {
          ok: false,
          reason: existingDeadLetters.reason,
          wroteAny: false,
        };
      }

      const snapshots = await writeAllMailSnapshots({
        outDir,
        mailItems: input.mailItems,
        blobsDir,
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
