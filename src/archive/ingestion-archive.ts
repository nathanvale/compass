import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import type { OriginalOutcome } from "agent-wiki-core/ingestion";
import type {
  StageCaptureActions,
  StageCaptureInput,
  StageCaptureResult,
} from "./ingestion-archive-capture.ts";
import { stageArchiveCapture } from "./ingestion-archive-capture.ts";
import type {
  BatchWriteCheck,
  MailArchiveAttachmentInput,
  MailArchiveItemInput,
} from "./ingestion-archive-mail.ts";
import {
  parseAttachmentSnapshot,
  checkAttachmentBlobs,
  writeMailSnapshots,
} from "./ingestion-archive-mail.ts";
import type { ArchiveReadOptions } from "./ingestion-archive-read.ts";
import { readArchiveSnapshot } from "./ingestion-archive-read.ts";
import type {
  DeadLetterArchiveInput,
  DeadLetterEntry,
  PortalStubArchiveInput,
  PortalStubEntry,
} from "./ingestion-archive-records.ts";
import {
  maxArchiveJsonBytes,
  readDeadLetters,
  readPortalStubs,
  writeDeadLetters,
  writePortalStubs,
} from "./ingestion-archive-records.ts";
import {
  buildArchiveFolder,
  checkArchiveFolderPath,
  checkArchivePathState,
  checkArchivePayload,
  readArchiveFingerprint,
  readArchiveJson,
  storeArchivePayload,
} from "./ingestion-archive-store.ts";
import type { CaptureSnapshotRecord } from "./ingestion-archive-window.ts";
import {
  listArchiveStubs,
  listArchiveCapturedItems,
  listArchiveResolvedStubs,
} from "./ingestion-archive-window.ts";
import type {
  ByteLimit,
  ContentFingerprint,
  MailAttachmentKey,
  MailMessageId,
} from "../mail/rules.ts";
import type { ResolvedStubExportItem } from "../mail/locator/rules.ts";
import { buildMailAttachmentSnapshotId } from "../mail/locator/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

export type {
  DeadLetterArchiveInput,
  DeadLetterEntry,
  MailArchiveAttachmentInput,
  MailArchiveItemInput,
  PortalStubArchiveInput,
  PortalStubEntry,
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
  readonly listStubs: (options: {
    readonly filter: "open-only" | "all";
  }) => Promise<RuleCheck<readonly PortalStubEntry[]>>;
  readonly stageCapture: (
    input: StageCaptureInput,
    hooks?: StageCaptureActions,
  ) => Promise<StageCaptureResult>;
  readonly listResolvedStubsInWindow: (window: {
    readonly effectiveSinceMs: number;
    readonly untilMs: number;
  }) => Promise<RuleCheck<readonly ResolvedStubExportItem[]>>;
  readonly listCapturedItemsInWindow: (window: {
    readonly effectiveSinceMs: number;
    readonly untilMs: number;
  }) => Promise<RuleCheck<readonly CaptureSnapshotRecord[]>>;
  readonly readOriginal: (
    locator: string,
    options?: ArchiveReadOptions,
  ) => Promise<OriginalOutcome>;
};

const archiveFolders: readonly (readonly string[])[] = [
  ["snapshots", "mail"],
  ["snapshots", "mail-attachment"],
  ["blobs", "sha256"],
];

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
        await unlink(stagingPath).catch((_error: unknown) => undefined);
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
      const attachmentsReady = await checkAttachmentBlobs(
        outDir,
        input.mailItems,
      );
      if (!attachmentsReady.ok) return failBeforeWrite(attachmentsReady.reason);

      const snapshots = await writeMailSnapshots({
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
    listStubs: async (filterOptions) => listArchiveStubs(outDir, filterOptions),
    stageCapture: async (input, hooks) =>
      stageArchiveCapture(outDir, input, hooks),
    listResolvedStubsInWindow: async (window) =>
      listArchiveResolvedStubs(outDir, window),
    listCapturedItemsInWindow: async (window) =>
      listArchiveCapturedItems(outDir, window),
    readOriginal: async (locator, readOptions) =>
      readArchiveSnapshot(outDir, locator, readOptions),
  };
}
