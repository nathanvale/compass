import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { OriginalOutcome } from "agent-wiki-core/ingestion";
import { captureContentTypes } from "./capture-payload.ts";
import {
  buildFeedLocator,
  IsoTimestamp,
  parseSourceLocator,
} from "./feed-export.ts";
import { maxArchiveJsonBytes } from "./ingestion-archive-records.ts";
import {
  checkArchiveFolderPath,
  checkArchivePathState,
  readArchiveJson,
} from "./ingestion-archive-store.ts";
import { parseCaptureSnapshot } from "./ingestion-archive-window.ts";
import { ContentFingerprint } from "./mail-config.ts";
import { parseMailCaptureLocator } from "./mail-locator.ts";
import type { FeedItemId } from "./rules.ts";
import { readRuleRecord } from "./rules.ts";

const noFollowFlag =
  typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const nonBlockFlag =
  typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
const readOnlySafeFlags = fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag;
const maxCapturePayloadBytes = 25 * 1024 * 1024;
const blobChunkSizeBytes = 64 * 1024;
const controlCharacterPattern = /\p{Cc}/u;
const loneSurrogatePattern =
  /(?:^|[^\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?:$|[^\udc00-\udfff])/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

export type ArchiveReadOptions = {
  readonly signal?: AbortSignal;
  readonly maxArchivedBytes?: number;
};

type ResolvedReadLimits = {
  readonly jsonMaxBytes: number;
  readonly blobMaxBytes: number;
  readonly signal: AbortSignal | undefined;
};

type OpenHandle = Awaited<ReturnType<typeof open>>;

type VerifiedBlobOutcome =
  | { readonly ok: true; readonly text: string | null }
  | { readonly ok: false };

function checkUtf8Text(raw: string): string | null {
  if (raw.length === 0 || loneSurrogatePattern.test(raw)) return null;
  try {
    return utf8Decoder.decode(utf8Encoder.encode(raw));
  } catch {
    return null;
  }
}

function decodeVerifiedUtf8Bytes(bytes: Buffer): string | null {
  try {
    const decoded = utf8Decoder.decode(bytes);
    return decoded.length === 0 || loneSurrogatePattern.test(decoded)
      ? null
      : decoded;
  } catch {
    return null;
  }
}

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

function resolveReadLimits(
  outDir: string,
  options?: ArchiveReadOptions,
): ResolvedReadLimits | null {
  if (
    outDir.length === 0 ||
    controlCharacterPattern.test(outDir) ||
    loneSurrogatePattern.test(outDir) ||
    options?.signal?.aborted
  ) {
    return null;
  }
  const maxBytes = options?.maxArchivedBytes;
  if (maxBytes !== undefined && readSafeSize(maxBytes, 0) === null) return null;
  return {
    jsonMaxBytes:
      maxBytes === undefined
        ? maxArchiveJsonBytes
        : Math.min(maxArchiveJsonBytes, maxBytes),
    blobMaxBytes: maxBytes === undefined ? maxCapturePayloadBytes : maxBytes,
    signal: options?.signal,
  };
}

function isTextCaptureType(contentType: string): boolean {
  return contentType === "text/plain" || contentType === "text/markdown";
}

function formatSummaryOutcome(lines: readonly string[]): OriginalOutcome {
  const checked = checkUtf8Text(lines.join("\n"));
  return checked === null
    ? { status: "unavailable" }
    : { status: "found", text: checked };
}

async function resolveVerifiedBlobPath(
  outDir: string,
  fingerprint: ContentFingerprint,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const blobsDir = await checkArchiveFolderPath(outDir, ["blobs", "sha256"]);
  if (signal?.aborted || blobsDir.kind !== "ok") return null;
  const blobPath = join(blobsDir.path, fingerprint.value);
  const blobState = await checkArchivePathState(blobPath);
  return !signal?.aborted && blobState.kind === "file" ? blobPath : null;
}

async function streamAndVerifyBlobHandle(
  handle: OpenHandle,
  fingerprint: ContentFingerprint,
  expectedSizeBytes: number,
  maxBytes: number,
  collectUtf8: boolean,
  signal: AbortSignal | undefined,
): Promise<VerifiedBlobOutcome> {
  const chunk = Buffer.alloc(
    Math.min(blobChunkSizeBytes, Math.max(expectedSizeBytes, 1)),
  );
  const hash = createHash("sha256");
  const collected: Buffer[] = [];
  let totalBytes = 0;
  while (true) {
    if (signal?.aborted) return { ok: false };
    const remaining = maxBytes - totalBytes + 1;
    const { bytesRead } = await handle.read(
      chunk,
      0,
      Math.min(chunk.length, remaining),
      null,
    );
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes || totalBytes > expectedSizeBytes) {
      return { ok: false };
    }
    const slice = chunk.subarray(0, bytesRead);
    hash.update(slice);
    if (collectUtf8) collected.push(Buffer.from(slice));
  }
  const digestMatches =
    !signal?.aborted &&
    totalBytes === expectedSizeBytes &&
    hash.digest("hex") === fingerprint.value;
  if (!digestMatches) return { ok: false };
  if (!collectUtf8) return { ok: true, text: null };
  const decoded = decodeVerifiedUtf8Bytes(Buffer.concat(collected));
  return decoded === null ? { ok: false } : { ok: true, text: decoded };
}

async function readVerifiedArchiveBlob(
  outDir: string,
  fingerprint: ContentFingerprint,
  expectedSizeBytes: number,
  collectUtf8: boolean,
  limits: ResolvedReadLimits,
): Promise<VerifiedBlobOutcome> {
  if (expectedSizeBytes > limits.blobMaxBytes) return { ok: false };
  const blobPath = await resolveVerifiedBlobPath(
    outDir,
    fingerprint,
    limits.signal,
  );
  if (blobPath === null) return { ok: false };

  let handle: OpenHandle | null = null;
  try {
    handle = await open(blobPath, readOnlySafeFlags);
    const stat = await handle.stat();
    const statOk =
      !limits.signal?.aborted &&
      stat.isFile() &&
      stat.size <= limits.blobMaxBytes &&
      stat.size === expectedSizeBytes;
    if (!statOk) return { ok: false };
    return await streamAndVerifyBlobHandle(
      handle,
      fingerprint,
      expectedSizeBytes,
      limits.blobMaxBytes,
      collectUtf8,
      limits.signal,
    );
  } catch {
    return { ok: false };
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
}

async function resolveCapturedBlobOutcome(
  outDir: string,
  meta: {
    readonly locator: string;
    readonly title: string;
    readonly occurred: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly fingerprint: ContentFingerprint;
  },
  limits: ResolvedReadLimits,
): Promise<OriginalOutcome> {
  const collectUtf8 = isTextCaptureType(meta.contentType);
  const verified = await readVerifiedArchiveBlob(
    outDir,
    meta.fingerprint,
    meta.sizeBytes,
    collectUtf8,
    limits,
  );
  if (!verified.ok) return { status: "unavailable" };
  if (collectUtf8 && verified.text !== null) {
    return { status: "found", text: verified.text };
  }
  return formatSummaryOutcome([
    "Captured Compass Item",
    `locator: ${meta.locator}`,
    `title: ${meta.title}`,
    `occurred: ${meta.occurred}`,
    `contentType: ${meta.contentType}`,
    `sizeBytes: ${String(meta.sizeBytes)}`,
    `fingerprint: ${meta.fingerprint.value}`,
    `blobPath: blobs/sha256/${meta.fingerprint.value}`,
  ]);
}

async function readSnapshotFile(
  outDir: string,
  relativeSegments: readonly string[],
  fileName: string,
  limits: ResolvedReadLimits,
): Promise<
  | { readonly kind: "found"; readonly path: string; readonly value: unknown }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable" }
> {
  if (limits.signal?.aborted) return { kind: "unavailable" };
  const folderCheck = await checkArchiveFolderPath(outDir, relativeSegments);
  if (limits.signal?.aborted) return { kind: "unavailable" };
  if (folderCheck.kind === "missing") return { kind: "not-found" };
  if (folderCheck.kind === "error") return { kind: "unavailable" };
  const snapshotPath = join(folderCheck.path, fileName);
  const loaded = await readArchiveJson(snapshotPath, limits.jsonMaxBytes);
  if (limits.signal?.aborted) return { kind: "unavailable" };
  if (loaded.kind === "missing") return { kind: "not-found" };
  if (loaded.kind === "error") return { kind: "unavailable" };
  return { kind: "found", path: snapshotPath, value: loaded.value };
}

async function readHydratedFeedOriginal(
  outDir: string,
  feedItemId: FeedItemId,
  limits: ResolvedReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readSnapshotFile(
    outDir,
    ["snapshots", "feed"],
    `${String(feedItemId.value)}.json`,
    limits,
  );
  if (loaded.kind !== "found") return { status: loaded.kind };
  const expectedLocator = buildFeedLocator(feedItemId);
  const title = readNonEmptyString(readRuleRecord(loaded.value, "title"));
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
    title === null ||
    !occurredCheck.ok ||
    contentType === null ||
    !captureContentTypes.has(contentType) ||
    sizeBytes === null ||
    !fingerprint.ok
  ) {
    return { status: "unavailable" };
  }
  return resolveCapturedBlobOutcome(
    outDir,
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
  outDir: string,
  snapshotId: string,
  expectedLocator: string,
  limits: ResolvedReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readSnapshotFile(
    outDir,
    ["snapshots", "mail"],
    `${snapshotId}.json`,
    limits,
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
  const checked = checkUtf8Text(formatted);
  return checked === null
    ? { status: "unavailable" }
    : { status: "found", text: checked };
}

async function readMailAttachmentOriginal(
  outDir: string,
  snapshotId: string,
  expectedLocator: string,
  limits: ResolvedReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readSnapshotFile(
    outDir,
    ["snapshots", "mail-attachment"],
    `${snapshotId}.json`,
    limits,
  );
  if (loaded.kind !== "found") return { status: loaded.kind };
  const parentLocator = readNonEmptyString(
    readRuleRecord(loaded.value, "parentLocator"),
  );
  const name = readNonEmptyString(readRuleRecord(loaded.value, "name"));
  const contentType = readNonEmptyString(
    readRuleRecord(loaded.value, "contentType"),
  );
  const sizeBytes = readSafeSize(readRuleRecord(loaded.value, "sizeBytes"), 0);
  const fingerprint = ContentFingerprint.parse(
    readRuleRecord(loaded.value, "fingerprint"),
  );
  if (
    readRuleRecord(loaded.value, "version") !== 1 ||
    readRuleRecord(loaded.value, "kind") !== "mail-attachment" ||
    readRuleRecord(loaded.value, "locator") !== expectedLocator ||
    parentLocator === null ||
    name === null ||
    contentType === null ||
    sizeBytes === null ||
    !fingerprint.ok
  ) {
    return { status: "unavailable" };
  }
  const verified = await readVerifiedArchiveBlob(
    outDir,
    fingerprint.value,
    sizeBytes,
    false,
    limits,
  );
  if (!verified.ok) return { status: "unavailable" };
  return formatSummaryOutcome([
    "Archived Compass Mail Attachment",
    `locator: ${expectedLocator}`,
    `parentLocator: ${parentLocator}`,
    `name: ${name}`,
    `contentType: ${contentType}`,
    `sizeBytes: ${String(sizeBytes)}`,
    `fingerprint: ${fingerprint.value.value}`,
    `blobPath: blobs/sha256/${fingerprint.value.value}`,
  ]);
}

async function readCaptureOriginal(
  outDir: string,
  fingerprint: ContentFingerprint,
  limits: ResolvedReadLimits,
): Promise<OriginalOutcome> {
  const loaded = await readSnapshotFile(
    outDir,
    ["snapshots", "capture"],
    `${fingerprint.value}.json`,
    limits,
  );
  if (loaded.kind !== "found") return { status: loaded.kind };
  const parsed = parseCaptureSnapshot(loaded.value, loaded.path);
  if (!parsed.ok) return { status: "unavailable" };
  return resolveCapturedBlobOutcome(
    outDir,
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
  const limits = resolveReadLimits(outDir, options);
  if (limits === null) return { status: "unavailable" };
  const parsedFeed = parseSourceLocator(locator);
  if (parsedFeed.kind === "version-unknown") {
    return { status: "version-unknown" };
  }
  if (parsedFeed.kind === "feed") {
    return readHydratedFeedOriginal(outDir, parsedFeed.feedItemId, limits);
  }
  const parsedMailOrCapture = parseMailCaptureLocator(locator);
  switch (parsedMailOrCapture.kind) {
    case "version-unknown":
      return { status: "version-unknown" };
    case "invalid":
      return { status: "not-found" };
    case "mail":
      return readMailItemOriginal(
        outDir,
        parsedMailOrCapture.snapshotId,
        locator,
        limits,
      );
    case "mail-attachment":
      return readMailAttachmentOriginal(
        outDir,
        parsedMailOrCapture.snapshotId,
        locator,
        limits,
      );
    case "capture":
      return readCaptureOriginal(
        outDir,
        parsedMailOrCapture.fingerprint,
        limits,
      );
    default: {
      const unhandled: never = parsedMailOrCapture;
      return unhandled;
    }
  }
}
