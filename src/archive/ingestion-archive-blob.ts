import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { OriginalOutcome } from "agent-wiki-core/ingestion";
import {
  checkArchiveFolderPath,
  checkArchivePathState,
  readArchiveJson,
} from "./ingestion-archive-store.ts";
import { readCauseCode } from "../portal/rules.ts";
import type { ContentFingerprint } from "../mail/rules.ts";

const noFollowFlag =
  typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const nonBlockFlag =
  typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
const readOnlySafeFlags = fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag;
const blobChunkSizeBytes = 64 * 1024;
const controlCharacterPattern = /\p{Cc}/u;
const loneSurrogatePattern =
  /(?:^|[^\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?:$|[^\udc00-\udfff])/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

type OpenHandle = Awaited<ReturnType<typeof open>>;

type StreamedBlobOutcome =
  | { readonly ok: true; readonly text: string | null }
  | { readonly ok: false; readonly causeCode?: string };

type VerifiedBlobOutcome =
  | {
      readonly ok: true;
      readonly text: string | null;
      readonly blobPath: string;
    }
  | { readonly ok: false; readonly causeCode?: string };

type SnapshotReadOutcome =
  | { readonly kind: "found"; readonly path: string; readonly value: unknown }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable" };

type BlobReadLimits = {
  readonly blobMaxBytes: number;
  readonly signal: AbortSignal | undefined;
};

export function checkArchiveFolderInput(outDir: unknown): string | null {
  if (
    typeof outDir !== "string" ||
    controlCharacterPattern.test(outDir) ||
    loneSurrogatePattern.test(outDir)
  ) {
    return null;
  }
  const trimmed = outDir.trim();
  return trimmed.length === 0 ? null : resolve(trimmed);
}

export function checkArchiveText(raw: string): string | null {
  if (raw.length === 0 || loneSurrogatePattern.test(raw)) return null;
  try {
    return utf8Decoder.decode(utf8Encoder.encode(raw));
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return null;
  }
}

function decodeVerifiedUtf8Bytes(bytes: Buffer): string | null {
  try {
    const decoded = utf8Decoder.decode(bytes);
    return decoded.length === 0 || loneSurrogatePattern.test(decoded)
      ? null
      : decoded;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return null;
  }
}

export function formatSummaryOutcome(
  lines: readonly string[],
): OriginalOutcome {
  const checked = checkArchiveText(lines.join("\n"));
  return checked === null
    ? { status: "unavailable" }
    : { status: "found", text: checked };
}

function isTextCaptureType(contentType: string): boolean {
  return contentType === "text/plain" || contentType === "text/markdown";
}

export async function readCaptureBlobOutcome(
  rootDir: string,
  meta: {
    readonly locator: string;
    readonly title: string;
    readonly occurred: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly fingerprint: ContentFingerprint;
  },
  limits: BlobReadLimits,
): Promise<OriginalOutcome> {
  const collectUtf8 = isTextCaptureType(meta.contentType);
  const verified = await readArchiveBlob(
    rootDir,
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

export async function readArchiveSnapshotEntry(
  rootDir: string,
  relativeSegments: readonly string[],
  entryName: string,
  jsonMaxBytes: number,
  signal: AbortSignal | undefined,
): Promise<SnapshotReadOutcome> {
  if (signal?.aborted) return { kind: "unavailable" };
  const folderCheck = await checkArchiveFolderPath(rootDir, relativeSegments);
  if (signal?.aborted) return { kind: "unavailable" };
  if (folderCheck.kind === "missing") return { kind: "not-found" };
  if (folderCheck.kind === "error") return { kind: "unavailable" };
  const snapshotPath = join(folderCheck.path, entryName);
  const loaded = await readArchiveJson(snapshotPath, jsonMaxBytes);
  if (signal?.aborted) return { kind: "unavailable" };
  if (loaded.kind === "missing") return { kind: "not-found" };
  if (loaded.kind === "error") return { kind: "unavailable" };
  return { kind: "found", path: snapshotPath, value: loaded.value };
}

async function resolveVerifiedBlobPath(
  rootDir: string,
  fingerprint: ContentFingerprint,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const blobsDir = await checkArchiveFolderPath(rootDir, ["blobs", "sha256"]);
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
): Promise<StreamedBlobOutcome> {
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

export async function readArchiveBlob(
  rootDir: string,
  fingerprint: ContentFingerprint,
  expectedSizeBytes: number,
  collectUtf8: boolean,
  limits: BlobReadLimits,
): Promise<VerifiedBlobOutcome> {
  if (expectedSizeBytes > limits.blobMaxBytes) return { ok: false };
  const blobPath = await resolveVerifiedBlobPath(
    rootDir,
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
    const streamed = await streamAndVerifyBlobHandle(
      handle,
      fingerprint,
      expectedSizeBytes,
      limits.blobMaxBytes,
      collectUtf8,
      limits.signal,
    );
    return streamed.ok ? { ...streamed, blobPath } : streamed;
  } catch (error) {
    return { ok: false, causeCode: readCauseCode(error) };
  } finally {
    if (handle !== null)
      await handle.close().catch((_error: unknown) => undefined);
  }
}
