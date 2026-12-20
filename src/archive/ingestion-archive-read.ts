import type { OriginalOutcome } from "agent-wiki-core/ingestion";
import { readArchivedAttachment } from "./archived-attachment.ts";
import { captureContentTypes, maxCaptureBytes } from "../capture/rules.ts";
import {
  buildAttachmentLocator,
  buildFeedLocator,
  IsoTimestamp,
  parseSourceLocator,
} from "../feed/rules.ts";
import {
  checkArchiveFolderInput,
  checkArchiveText,
  formatSummaryOutcome,
  readArchiveBlob,
  readArchiveSnapshotEntry,
  readCaptureBlobOutcome,
} from "./ingestion-archive-blob.ts";
import { maxArchiveJsonBytes } from "./ingestion-archive-records.ts";
import { parseCaptureSnapshot } from "./ingestion-archive-window.ts";
import { ContentFingerprint } from "../mail/rules.ts";
import { parseMailCaptureLocator } from "../mail/locator/rules.ts";
import type { AttachmentId, FeedItemId } from "../portal/rules.ts";
import { readRuleRecord } from "../portal/rules.ts";

export type ArchiveReadOptions = {
  readonly signal?: AbortSignal;
  readonly maxArchivedBytes?: number;
};

export type ArchiveReadLimits = {
  readonly rootDir: string;
  readonly metadataJsonMaxBytes: number;
  readonly mailJsonMaxBytes: number;
  readonly blobMaxBytes: number;
  readonly signal: AbortSignal | undefined;
};

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readSafeSize(value: unknown, min: number): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min
    ? value
    : null;
}

export function checkArchiveReadLimits(
  outDir: string,
  options?: ArchiveReadOptions,
): ArchiveReadLimits | null {
  if (options?.signal?.aborted) return null;
  const rootDir = checkArchiveFolderInput(outDir);
  if (rootDir === null) return null;
  const maxBytes = options?.maxArchivedBytes;
  if (maxBytes !== undefined && readSafeSize(maxBytes, 0) === null) return null;
  const effectivePayloadCap =
    maxBytes === undefined ? maxCaptureBytes : maxBytes;
  return {
    rootDir,
    metadataJsonMaxBytes: maxArchiveJsonBytes,
    mailJsonMaxBytes: Math.max(maxArchiveJsonBytes, effectivePayloadCap * 2),
    blobMaxBytes: effectivePayloadCap,
    signal: options?.signal,
  };
}

async function readAttachmentOriginal(
  attachmentId: AttachmentId,
  locator: string,
  limits: ArchiveReadLimits,
): Promise<OriginalOutcome> {
  if (buildAttachmentLocator(attachmentId) !== locator) {
    return { status: "not-found" };
  }
  try {
    const archived = await readArchivedAttachment(
      limits.rootDir,
      attachmentId,
      {
        maxBytes: limits.blobMaxBytes,
        ...(limits.signal === undefined ? {} : { signal: limits.signal }),
      },
    );
    if (limits.signal?.aborted) return { status: "unavailable" };
    switch (archived.kind) {
      case "found": {
        const checked = checkArchiveText(archived.text);
        return checked === null
          ? { status: "unavailable" }
          : { status: "found", text: checked };
      }
      case "not-found":
        return { status: "not-found" };
      case "unavailable":
        return { status: "unavailable" };
      default: {
        const unhandled: never = archived;
        return unhandled;
      }
    }
  } catch (error) {
    void error;
    return { status: "unavailable" };
  }
}

async function readHydratedFeedOriginal(
  feedItemId: FeedItemId,
  limits: ArchiveReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readArchiveSnapshotEntry(
    limits.rootDir,
    ["snapshots", "feed"],
    `${String(feedItemId.value)}.json`,
    limits.metadataJsonMaxBytes,
    limits.signal,
  );
  if (loaded.kind !== "found") return { status: loaded.kind };
  const expectedLocator = buildFeedLocator(feedItemId);
  const title = readRuleRecord(loaded.value, "title");
  const occurredCheck = IsoTimestamp.parse(
    readRuleRecord(loaded.value, "occurred"),
  );
  const contentType = readNonEmptyString(
    readRuleRecord(loaded.value, "contentType"),
  );
  const sizeBytes = readSafeSize(readRuleRecord(loaded.value, "sizeBytes"), 1);
  const fingerprint = ContentFingerprint.parse(
    readRuleRecord(loaded.value, "fingerprint"),
  );
  if (
    readRuleRecord(loaded.value, "version") !== 1 ||
    readRuleRecord(loaded.value, "kind") !== "feed-item" ||
    readRuleRecord(loaded.value, "locator") !== expectedLocator ||
    readRuleRecord(loaded.value, "feedItemId") !== feedItemId.value ||
    typeof title !== "string" ||
    !occurredCheck.ok ||
    contentType === null ||
    !captureContentTypes.has(contentType) ||
    sizeBytes === null ||
    !fingerprint.ok
  ) {
    return { status: "unavailable" };
  }
  return readCaptureBlobOutcome(
    limits.rootDir,
    {
      locator: expectedLocator,
      title,
      occurred: occurredCheck.value.value,
      contentType,
      sizeBytes,
      fingerprint: fingerprint.value,
    },
    limits,
  );
}

async function readMailItemOriginal(
  snapshotId: string,
  expectedLocator: string,
  limits: ArchiveReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readArchiveSnapshotEntry(
    limits.rootDir,
    ["snapshots", "mail"],
    `${snapshotId}.json`,
    limits.mailJsonMaxBytes,
    limits.signal,
  );
  if (loaded.kind !== "found") return { status: loaded.kind };
  const from = readRuleRecord(loaded.value, "from");
  const subject = readRuleRecord(loaded.value, "subject");
  const bodyText = readRuleRecord(loaded.value, "bodyText");
  const occurredCheck = IsoTimestamp.parse(
    readRuleRecord(loaded.value, "occurred"),
  );
  if (
    readRuleRecord(loaded.value, "version") !== 1 ||
    readRuleRecord(loaded.value, "kind") !== "mail-item" ||
    readRuleRecord(loaded.value, "locator") !== expectedLocator ||
    typeof from !== "string" ||
    typeof subject !== "string" ||
    typeof bodyText !== "string" ||
    !occurredCheck.ok
  ) {
    return { status: "unavailable" };
  }
  const headerLines = [
    `Subject: ${subject}`,
    `From: ${from}`,
    `Occurred: ${occurredCheck.value.value}`,
  ].join("\n");
  const formatted =
    bodyText.trim().length > 0 ? `${headerLines}\n\n${bodyText}` : headerLines;
  const checked = checkArchiveText(formatted);
  if (
    checked === null ||
    Buffer.byteLength(checked, "utf8") > limits.blobMaxBytes
  ) {
    return { status: "unavailable" };
  }
  return { status: "found", text: checked };
}

export type MailAttachmentSnapshot = {
  readonly parentLocator: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fingerprint: ContentFingerprint;
};

export function parseMailAttachmentSnapshot(
  raw: unknown,
  expectedLocator: string,
): MailAttachmentSnapshot | null {
  const parentLocator = readNonEmptyString(
    readRuleRecord(raw, "parentLocator"),
  );
  const name = readRuleRecord(raw, "name");
  const contentType = readNonEmptyString(readRuleRecord(raw, "contentType"));
  const sizeBytes = readSafeSize(readRuleRecord(raw, "sizeBytes"), 0);
  const fingerprint = ContentFingerprint.parse(
    readRuleRecord(raw, "fingerprint"),
  );
  if (
    readRuleRecord(raw, "version") !== 1 ||
    readRuleRecord(raw, "kind") !== "mail-attachment" ||
    readRuleRecord(raw, "locator") !== expectedLocator ||
    parentLocator === null ||
    typeof name !== "string" ||
    contentType === null ||
    sizeBytes === null ||
    !fingerprint.ok
  ) {
    return null;
  }
  return {
    parentLocator,
    name,
    contentType,
    sizeBytes,
    fingerprint: fingerprint.value,
  };
}

async function readMailAttachmentOriginal(
  snapshotId: string,
  expectedLocator: string,
  limits: ArchiveReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readArchiveSnapshotEntry(
    limits.rootDir,
    ["snapshots", "mail-attachment"],
    `${snapshotId}.json`,
    limits.metadataJsonMaxBytes,
    limits.signal,
  );
  if (loaded.kind !== "found") return { status: loaded.kind };
  const snapshot = parseMailAttachmentSnapshot(loaded.value, expectedLocator);
  if (snapshot === null) return { status: "unavailable" };
  const verified = await readArchiveBlob(
    limits.rootDir,
    snapshot.fingerprint,
    snapshot.sizeBytes,
    false,
    limits,
  );
  if (!verified.ok) return { status: "unavailable" };
  return formatSummaryOutcome([
    "Archived Compass Mail Attachment",
    `locator: ${expectedLocator}`,
    `parentLocator: ${snapshot.parentLocator}`,
    `name: ${snapshot.name}`,
    `contentType: ${snapshot.contentType}`,
    `sizeBytes: ${String(snapshot.sizeBytes)}`,
    `fingerprint: ${snapshot.fingerprint.value}`,
    `blobPath: blobs/sha256/${snapshot.fingerprint.value}`,
  ]);
}

async function readCaptureOriginal(
  fingerprint: ContentFingerprint,
  limits: ArchiveReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readArchiveSnapshotEntry(
    limits.rootDir,
    ["snapshots", "capture"],
    `${fingerprint.value}.json`,
    limits.metadataJsonMaxBytes,
    limits.signal,
  );
  if (loaded.kind !== "found") return { status: loaded.kind };
  const parsed = parseCaptureSnapshot(loaded.value, loaded.path);
  if (!parsed.ok) return { status: "unavailable" };
  return readCaptureBlobOutcome(
    limits.rootDir,
    {
      locator: parsed.value.locator,
      title: parsed.value.title,
      occurred: parsed.value.occurred,
      contentType: parsed.value.contentType,
      sizeBytes: parsed.value.sizeBytes,
      fingerprint,
    },
    limits,
  );
}

export async function readArchiveSnapshot(
  outDir: string,
  locator: string,
  options?: ArchiveReadOptions,
): Promise<OriginalOutcome> {
  const limits = checkArchiveReadLimits(outDir, options);
  if (limits === null) return { status: "unavailable" };
  const parsedFeed = parseSourceLocator(locator);
  if (parsedFeed.kind === "version-unknown") {
    return { status: "version-unknown" };
  }
  if (parsedFeed.kind === "feed") {
    return readHydratedFeedOriginal(parsedFeed.feedItemId, limits);
  }
  if (parsedFeed.kind === "attachment") {
    return readAttachmentOriginal(parsedFeed.attachmentId, locator, limits);
  }
  const parsedMailOrCapture = parseMailCaptureLocator(locator);
  switch (parsedMailOrCapture.kind) {
    case "version-unknown":
      return { status: "version-unknown" };
    case "invalid":
      return { status: "not-found" };
    case "mail":
      return readMailItemOriginal(
        parsedMailOrCapture.snapshotId,
        locator,
        limits,
      );
    case "mail-attachment":
      return readMailAttachmentOriginal(
        parsedMailOrCapture.snapshotId,
        locator,
        limits,
      );
    case "capture":
      return readCaptureOriginal(parsedMailOrCapture.fingerprint, limits);
    default: {
      const unhandled: never = parsedMailOrCapture;
      return unhandled;
    }
  }
}
