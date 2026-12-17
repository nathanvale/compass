import { join } from "node:path";
import type { CapturePayload } from "../capture/rules.ts";
import { captureContentTypes } from "../capture/rules.ts";
import { buildFeedLocator } from "../feed/rules.ts";
import { parseAttachmentSnapshot } from "./ingestion-archive-mail.ts";
import type {
  MailAttachmentSnapshotRecord,
  PortalStubEntry,
} from "./ingestion-archive-records.ts";
import { maxArchiveJsonBytes } from "./ingestion-archive-records.ts";
import {
  checkArchiveFolderPath,
  checkArchivePathState,
  checkArchivePayload,
  readArchiveJson,
} from "./ingestion-archive-store.ts";
import { ContentFingerprint, MailMessageId } from "../mail/rules.ts";
import type { ResolvedStubExportItem } from "../mail/locator/rules.ts";
import {
  buildMailAttachmentLocator,
  buildMailAttachmentSnapshotId,
} from "../mail/locator/rules.ts";
import { redactedMailText } from "../mail/locator/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";
import { FeedItemId, readRuleRecord } from "../portal/rules.ts";

type FeedCaptureSnapshotRecord = {
  readonly version: 1;
  readonly kind: "feed-item";
  readonly locator: string;
  readonly feedItemId: number;
  readonly stubId: string;
  readonly mailMessageId: string;
  readonly schoolId: string;
  readonly title: string;
  readonly occurred: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fingerprint: string;
  readonly recordedAt: string;
};

type PreparedStubTarget = {
  readonly locator: string;
  readonly relativeSegments: readonly string[];
  readonly fileName: string;
  readonly title: string;
  readonly snapshotPayload:
    | FeedCaptureSnapshotRecord
    | MailAttachmentSnapshotRecord;
};

export function buildStubTarget(
  stub: PortalStubEntry,
  payload: CapturePayload,
  recordedAt: string,
): RuleCheck<PreparedStubTarget> {
  if (stub.kind === "news-stub") {
    const feedId = FeedItemId.parse(stub.feedItemId);
    if (!feedId.ok) {
      return {
        ok: false,
        reason: `Portal stub "${stub.stubId}" has invalid feedItemId: ${feedId.reason}`,
      };
    }
    const locator = buildFeedLocator(feedId.value);
    const safeTitle = redactedMailText(stub.title);
    const snapshotPayload: FeedCaptureSnapshotRecord = {
      version: 1,
      kind: "feed-item",
      locator,
      feedItemId: feedId.value.value,
      stubId: stub.stubId,
      mailMessageId: stub.mailMessageId,
      schoolId: stub.schoolId,
      title: safeTitle,
      occurred: stub.occurred,
      contentType: payload.contentType,
      sizeBytes: payload.sizeBytes,
      fingerprint: payload.fingerprint.value,
      recordedAt,
    };
    return {
      ok: true,
      value: {
        locator,
        relativeSegments: ["snapshots", "feed"],
        fileName: `${String(feedId.value.value)}.json`,
        title: safeTitle,
        snapshotPayload,
      },
    };
  }
  const mailMessageId = MailMessageId.parse(stub.mailMessageId);
  if (!mailMessageId.ok) {
    return {
      ok: false,
      reason: `Portal stub "${stub.stubId}" has invalid mailMessageId: ${mailMessageId.reason}`,
    };
  }
  const key = {
    kind: "portal-download" as const,
    downloadUuid: stub.downloadUuid.toLowerCase(),
  };
  const locator = buildMailAttachmentLocator(mailMessageId.value, key);
  const safeName = redactedMailText(stub.name);
  const snapshotPayload: MailAttachmentSnapshotRecord = {
    version: 1,
    kind: "mail-attachment",
    locator,
    parentLocator: stub.parentMailLocator,
    mailMessageId: mailMessageId.value.value,
    attachmentKey: key,
    name: safeName,
    contentType: payload.contentType,
    sizeBytes: payload.sizeBytes,
    fingerprint: payload.fingerprint.value,
    occurred: stub.occurred,
  };
  return {
    ok: true,
    value: {
      locator,
      relativeSegments: ["snapshots", "mail-attachment"],
      fileName: `${buildMailAttachmentSnapshotId(mailMessageId.value, key)}.json`,
      title: safeName,
      snapshotPayload,
    },
  };
}

function checkArchiveJsonSize(
  fileName: string,
  payload: unknown,
  maxBytes: number,
): RuleCheck<true> {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    return {
      ok: false,
      reason: `Archive JSON ${fileName} exceeds ${String(maxBytes)} bytes.`,
    };
  }
  return { ok: true, value: true };
}

export async function checkCapturePreWrite(options: {
  readonly outDir: string;
  readonly fingerprint: ContentFingerprint;
  readonly relativeSegments: readonly string[];
  readonly fileName: string;
  readonly snapshotPayload: unknown;
  readonly stubsPath: string | null;
  readonly stubsPayload: unknown;
}): Promise<RuleCheck<true>> {
  const snapshotSize = checkArchiveJsonSize(
    options.fileName,
    options.snapshotPayload,
    maxArchiveJsonBytes,
  );
  if (!snapshotSize.ok) return snapshotSize;

  if (options.stubsPayload !== null) {
    const stubsSize = checkArchiveJsonSize(
      "portal-stubs.json",
      options.stubsPayload,
      maxArchiveJsonBytes,
    );
    if (!stubsSize.ok) return stubsSize;
  }

  const blobsDir = await checkArchiveFolderPath(options.outDir, [
    "blobs",
    "sha256",
  ]);
  if (blobsDir.kind === "error") {
    return { ok: false, reason: blobsDir.reason };
  }
  if (blobsDir.kind === "ok") {
    const blobState = await checkArchivePathState(
      join(blobsDir.path, options.fingerprint.value),
    );
    if (blobState.kind === "error") {
      return { ok: false, reason: blobState.reason };
    }
  }

  const snapshotDir = await checkArchiveFolderPath(
    options.outDir,
    options.relativeSegments,
  );
  if (snapshotDir.kind === "error") {
    return { ok: false, reason: snapshotDir.reason };
  }
  if (snapshotDir.kind === "ok") {
    const snapshotState = await checkArchivePathState(
      join(snapshotDir.path, options.fileName),
    );
    if (snapshotState.kind === "error") {
      return { ok: false, reason: snapshotState.reason };
    }
  }

  if (options.stubsPath !== null) {
    const stubsState = await checkArchivePathState(options.stubsPath);
    if (stubsState.kind === "error") {
      return { ok: false, reason: stubsState.reason };
    }
  }

  return { ok: true, value: true };
}

export async function checkArchiveBlob(
  outDir: string,
  fingerprint: ContentFingerprint,
  expectedSizeBytes: number,
  label: string,
): Promise<RuleCheck<string>> {
  const blobsDir = await checkArchiveFolderPath(outDir, ["blobs", "sha256"]);
  if (blobsDir.kind !== "ok") {
    return {
      ok: false,
      reason:
        blobsDir.kind === "error"
          ? blobsDir.reason
          : `CAS blobs directory blobs/sha256 is missing for ${label}.`,
    };
  }
  return checkBlobUnderDir(
    blobsDir.path,
    fingerprint,
    expectedSizeBytes,
    label,
  );
}

async function checkBlobUnderDir(
  blobsDir: string,
  fingerprint: ContentFingerprint,
  expectedSizeBytes: number,
  label: string,
): Promise<RuleCheck<string>> {
  const blobPath = join(blobsDir, fingerprint.value);
  const blobState = await checkArchivePathState(blobPath);
  if (blobState.kind !== "file") {
    return {
      ok: false,
      reason:
        blobState.kind === "error"
          ? blobState.reason
          : `CAS blob ${blobPath} is missing for ${label}.`,
    };
  }
  const verified = await checkArchivePayload(
    blobPath,
    expectedSizeBytes,
    fingerprint,
  );
  if (!verified.ok) return verified;
  return { ok: true, value: blobPath };
}

export async function checkResolvedStubState(options: {
  readonly outDir: string;
  readonly stub: PortalStubEntry;
  readonly expectedSizeBytes: number;
  readonly fingerprint: ContentFingerprint;
}): Promise<
  RuleCheck<{ readonly blobPath: string; readonly snapshotPath: string }>
> {
  const blobsDir = await checkArchiveFolderPath(options.outDir, [
    "blobs",
    "sha256",
  ]);
  if (blobsDir.kind !== "ok") {
    return {
      ok: false,
      reason:
        blobsDir.kind === "error"
          ? blobsDir.reason
          : `CAS blobs directory blobs/sha256 is missing for resolved Portal stub "${options.stub.stubId}".`,
    };
  }
  if (options.stub.kind === "news-stub") {
    const feedId = FeedItemId.parse(options.stub.feedItemId);
    if (!feedId.ok) {
      return {
        ok: false,
        reason: `Resolved Portal stub "${options.stub.stubId}" has invalid feedItemId: ${feedId.reason}`,
      };
    }
    return checkResolvedNewsStub({
      outDir: options.outDir,
      blobsDir: blobsDir.path,
      stubId: options.stub.stubId,
      fingerprint: options.fingerprint,
      expectedSizeBytes: options.expectedSizeBytes,
      feedItemId: feedId.value,
    });
  }
  const mailMessageId = MailMessageId.parse(options.stub.mailMessageId);
  if (!mailMessageId.ok) {
    return {
      ok: false,
      reason: `Resolved Portal stub "${options.stub.stubId}" has invalid mailMessageId: ${mailMessageId.reason}`,
    };
  }
  return checkResolvedDownloadStub({
    outDir: options.outDir,
    blobsDir: blobsDir.path,
    stubId: options.stub.stubId,
    fingerprint: options.fingerprint,
    expectedSizeBytes: options.expectedSizeBytes,
    mailMessageId: mailMessageId.value,
    downloadUuid: options.stub.downloadUuid.toLowerCase(),
  });
}

async function checkResolvedNewsStub(options: {
  readonly outDir: string;
  readonly blobsDir: string;
  readonly stubId: string;
  readonly fingerprint: ContentFingerprint;
  readonly expectedSizeBytes: number | undefined;
  readonly feedItemId: FeedItemId;
}): Promise<
  RuleCheck<{ readonly blobPath: string; readonly snapshotPath: string }>
> {
  const feedDir = await checkArchiveFolderPath(options.outDir, [
    "snapshots",
    "feed",
  ]);
  if (feedDir.kind !== "ok") {
    return {
      ok: false,
      reason:
        feedDir.kind === "error"
          ? feedDir.reason
          : `Feed snapshot directory snapshots/feed is missing for resolved Portal stub "${options.stubId}".`,
    };
  }
  const snapshotPath = join(
    feedDir.path,
    `${String(options.feedItemId.value)}.json`,
  );
  const loaded = await readArchiveJson(snapshotPath, maxArchiveJsonBytes);
  if (loaded.kind !== "found") {
    return {
      ok: false,
      reason:
        loaded.kind === "error"
          ? loaded.reason
          : `Archive snapshot ${snapshotPath} is missing for resolved Portal stub "${options.stubId}".`,
    };
  }
  const sizeBytes = readRuleRecord(loaded.value, "sizeBytes");
  const contentType = readRuleRecord(loaded.value, "contentType");
  const sizeMatches =
    typeof sizeBytes === "number" &&
    Number.isSafeInteger(sizeBytes) &&
    sizeBytes > 0 &&
    (options.expectedSizeBytes === undefined ||
      options.expectedSizeBytes === sizeBytes);
  const fieldsMatch =
    readRuleRecord(loaded.value, "version") === 1 &&
    readRuleRecord(loaded.value, "kind") === "feed-item" &&
    readRuleRecord(loaded.value, "locator") ===
      buildFeedLocator(options.feedItemId) &&
    readRuleRecord(loaded.value, "feedItemId") === options.feedItemId.value &&
    readRuleRecord(loaded.value, "fingerprint") === options.fingerprint.value &&
    typeof contentType === "string" &&
    captureContentTypes.has(contentType);
  if (!sizeMatches || !fieldsMatch) {
    return {
      ok: false,
      reason: `Archive snapshot ${snapshotPath} for resolved Portal stub "${options.stubId}" is corrupt or mismatched.`,
    };
  }
  const blobCheck = await checkBlobUnderDir(
    options.blobsDir,
    options.fingerprint,
    sizeBytes,
    `resolved Portal stub "${options.stubId}"`,
  );
  if (!blobCheck.ok) return blobCheck;
  return { ok: true, value: { blobPath: blobCheck.value, snapshotPath } };
}

async function checkResolvedDownloadStub(options: {
  readonly outDir: string;
  readonly blobsDir: string;
  readonly stubId: string;
  readonly fingerprint: ContentFingerprint;
  readonly expectedSizeBytes: number | undefined;
  readonly mailMessageId: MailMessageId;
  readonly downloadUuid: string;
}): Promise<
  RuleCheck<{ readonly blobPath: string; readonly snapshotPath: string }>
> {
  const attDir = await checkArchiveFolderPath(options.outDir, [
    "snapshots",
    "mail-attachment",
  ]);
  if (attDir.kind !== "ok") {
    return {
      ok: false,
      reason:
        attDir.kind === "error"
          ? attDir.reason
          : `Attachment snapshot directory snapshots/mail-attachment is missing for resolved Portal stub "${options.stubId}".`,
    };
  }
  const key = {
    kind: "portal-download" as const,
    downloadUuid: options.downloadUuid,
  };
  const snapshotPath = join(
    attDir.path,
    `${buildMailAttachmentSnapshotId(options.mailMessageId, key)}.json`,
  );
  const loaded = await readArchiveJson(snapshotPath, maxArchiveJsonBytes);
  if (loaded.kind !== "found") {
    return {
      ok: false,
      reason:
        loaded.kind === "error"
          ? loaded.reason
          : `Archive snapshot ${snapshotPath} is missing for resolved Portal stub "${options.stubId}".`,
    };
  }
  const parsed = parseAttachmentSnapshot(
    loaded.value,
    options.mailMessageId,
    key,
    snapshotPath,
  );
  if (!parsed.ok) return parsed;
  const matches =
    readRuleRecord(loaded.value, "locator") ===
      buildMailAttachmentLocator(options.mailMessageId, key) &&
    captureContentTypes.has(parsed.value.contentType) &&
    parsed.value.fingerprint.value === options.fingerprint.value &&
    parsed.value.sizeBytes > 0 &&
    (options.expectedSizeBytes === undefined ||
      options.expectedSizeBytes === parsed.value.sizeBytes);
  if (!matches) {
    return {
      ok: false,
      reason: `Archive snapshot ${snapshotPath} for resolved Portal stub "${options.stubId}" does not match portal-stubs.json fingerprint or size.`,
    };
  }
  const blobCheck = await checkBlobUnderDir(
    options.blobsDir,
    options.fingerprint,
    parsed.value.sizeBytes,
    `resolved Portal stub "${options.stubId}"`,
  );
  if (!blobCheck.ok) return blobCheck;
  return { ok: true, value: { blobPath: blobCheck.value, snapshotPath } };
}

export async function checkResolvedStubArchive(options: {
  readonly outDir: string;
  readonly blobsDir: string;
  readonly stubId: string;
  readonly fingerprint: string;
  readonly expectedSizeBytes: number | undefined;
  readonly item: ResolvedStubExportItem;
}): Promise<RuleCheck<true>> {
  const fingerprint = ContentFingerprint.parse(options.fingerprint);
  if (!fingerprint.ok) {
    return {
      ok: false,
      reason: `Resolved Portal stub "${options.stubId}" has invalid ContentFingerprint: ${fingerprint.reason}`,
    };
  }
  const verified =
    options.item.kind === "news-stub"
      ? await checkResolvedNewsStub({
          outDir: options.outDir,
          blobsDir: options.blobsDir,
          stubId: options.stubId,
          fingerprint: fingerprint.value,
          expectedSizeBytes: options.expectedSizeBytes,
          feedItemId: options.item.feedItemId,
        })
      : await checkResolvedDownloadStub({
          outDir: options.outDir,
          blobsDir: options.blobsDir,
          stubId: options.stubId,
          fingerprint: fingerprint.value,
          expectedSizeBytes: options.expectedSizeBytes,
          mailMessageId: options.item.mailMessageId,
          downloadUuid: options.item.downloadUuid,
        });
  return verified.ok ? { ok: true, value: true } : verified;
}
