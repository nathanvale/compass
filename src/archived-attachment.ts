import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AttachmentId, RuleCheck } from "./rules.ts";

const defaultMaxArchivedBytes = 50 * 1024 * 1024;
const maxMetadataSummaryBytes = 4096;
const readChunkBytes = 64 * 1024;
const positiveIntegerFolderPattern = /^[1-9][0-9]*$/;
const controlCharacterPattern = /\p{Cc}/u;
const loneSurrogatePattern =
  /(?:^|[^\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?:$|[^\udc00-\udfff])/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

export type ArchivedAttachmentOutcome =
  | {
      readonly kind: "found";
      readonly feedItemId: number;
      readonly attachmentId: number;
      readonly name: string;
      readonly sizeBytes: number;
      readonly sha256: string;
      readonly text: string;
    }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable"; readonly reason: string };

type ArchivedAttachmentOptions = {
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
};

type DirectoryReadOutcome =
  | { readonly kind: "ok"; readonly names: readonly string[] }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable"; readonly reason: string };

type FileHashOutcome =
  | { readonly kind: "ok"; readonly sizeBytes: number; readonly sha256: string }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable"; readonly reason: string };

function isNoEntryError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "code") === "ENOENT"
  );
}

function unavailableArchive(reason: string): ArchivedAttachmentOutcome {
  return { kind: "unavailable", reason };
}

function codeUnitOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function readDirectoryNames(
  folder: string,
): Promise<DirectoryReadOutcome> {
  try {
    const rawEntries = await readdir(folder, { encoding: "buffer" });
    const names = rawEntries.map((rawEntry) => utf8Decoder.decode(rawEntry));
    return { kind: "ok", names: names.toSorted(codeUnitOrder) };
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : {
          kind: "unavailable",
          reason: `Could not read archived Attachment folder ${folder}.`,
        };
  }
}

async function hashOpenFile(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<FileHashOutcome> {
  const stat = await handle.stat();
  if (!stat.isFile()) {
    return {
      kind: "unavailable",
      reason: "Archived Attachment path is not a regular file.",
    };
  }
  if (stat.size > maxBytes) {
    return {
      kind: "unavailable",
      reason: "Archived Attachment exceeded the maximum read size.",
    };
  }
  const hasher = createHash("sha256");
  const buffer = new Uint8Array(Math.min(readChunkBytes, maxBytes + 1));
  let totalBytes = 0;
  while (true) {
    if (signal?.aborted) {
      return {
        kind: "unavailable",
        reason: "Archived Attachment read was cancelled.",
      };
    }
    const toRead = Math.min(buffer.byteLength, maxBytes - totalBytes + 1);
    const step = await handle.read(buffer, 0, toRead, totalBytes);
    if (step.bytesRead === 0) break;
    totalBytes += step.bytesRead;
    if (totalBytes > maxBytes) {
      return {
        kind: "unavailable",
        reason: "Archived Attachment exceeded the maximum read size.",
      };
    }
    hasher.update(buffer.subarray(0, step.bytesRead));
  }
  return { kind: "ok", sizeBytes: totalBytes, sha256: hasher.digest("hex") };
}

async function hashRegularFile(
  candidatePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<FileHashOutcome> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      candidatePath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    return await hashOpenFile(handle, maxBytes, signal);
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : {
          kind: "unavailable",
          reason: `Could not read archived Attachment ${candidatePath}.`,
        };
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
}

function formatArchivedAttachmentSummary(input: {
  readonly feedItemId: number;
  readonly attachmentId: number;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}): RuleCheck<string> {
  const rawSummary = [
    "Archived Compass Attachment",
    `attachmentId: ${String(input.attachmentId)}`,
    `feedItemId: ${String(input.feedItemId)}`,
    `fileName: ${input.fileName}`,
    `archivePath: ${String(input.feedItemId)}/${input.fileName}`,
    `sizeBytes: ${String(input.sizeBytes)}`,
    `sha256: ${input.sha256}`,
  ].join("\n");
  if (loneSurrogatePattern.test(rawSummary)) {
    return {
      ok: false,
      reason: "Archived Attachment metadata contained invalid UTF-8.",
    };
  }
  const encoded = utf8Encoder.encode(rawSummary);
  if (encoded.byteLength > maxMetadataSummaryBytes) {
    return {
      ok: false,
      reason: "Archived Attachment metadata summary exceeded byte limit.",
    };
  }
  try {
    return { ok: true, value: utf8Decoder.decode(encoded) };
  } catch {
    return {
      ok: false,
      reason: "Archived Attachment metadata failed UTF-8 verification.",
    };
  }
}

async function readMatchedArchivedFile(input: {
  readonly itemFolder: string;
  readonly feedItemId: number;
  readonly attachmentId: AttachmentId;
  readonly fileName: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}): Promise<ArchivedAttachmentOutcome> {
  const candidatePath = join(input.itemFolder, input.fileName);
  if (dirname(candidatePath) !== input.itemFolder) {
    return unavailableArchive(
      "Archived Attachment path escaped its Feed item folder.",
    );
  }
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(candidatePath);
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : unavailableArchive(
          `Could not inspect archived Attachment ${candidatePath}.`,
        );
  }
  if (stat.isSymbolicLink()) {
    return unavailableArchive(
      "Archived Attachment path must not be a symlink.",
    );
  }
  if (!stat.isFile()) {
    return unavailableArchive(
      "Archived Attachment path is not a regular file.",
    );
  }
  const hashed = await hashRegularFile(
    candidatePath,
    input.maxBytes,
    input.signal,
  );
  if (hashed.kind !== "ok") return hashed;
  const summary = formatArchivedAttachmentSummary({
    feedItemId: input.feedItemId,
    attachmentId: input.attachmentId.value,
    fileName: input.fileName,
    sizeBytes: hashed.sizeBytes,
    sha256: hashed.sha256,
  });
  if (!summary.ok) return unavailableArchive(summary.reason);
  return {
    kind: "found",
    feedItemId: input.feedItemId,
    attachmentId: input.attachmentId.value,
    name: input.fileName,
    sizeBytes: hashed.sizeBytes,
    sha256: hashed.sha256,
    text: summary.value,
  };
}

async function scanFeedItemFolder(input: {
  readonly rootFolder: string;
  readonly feedItemFolderName: string;
  readonly attachmentId: AttachmentId;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}): Promise<ArchivedAttachmentOutcome> {
  const itemFolder = join(input.rootFolder, input.feedItemFolderName);
  let folderStat: Awaited<ReturnType<typeof lstat>>;
  try {
    folderStat = await lstat(itemFolder);
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : unavailableArchive(`Could not inspect Feed item folder ${itemFolder}.`);
  }
  if (folderStat.isSymbolicLink()) {
    return unavailableArchive(
      "Archived Attachment folder must not be a symlink.",
    );
  }
  if (!folderStat.isDirectory()) return { kind: "not-found" };
  const listed = await readDirectoryNames(itemFolder);
  if (listed.kind !== "ok") return listed;
  const prefix = `${String(input.attachmentId.value)}-`;
  const feedItemId = Number(input.feedItemFolderName);
  for (const fileName of listed.names) {
    if (!fileName.startsWith(prefix) || fileName.length <= prefix.length)
      continue;
    const matched = await readMatchedArchivedFile({
      itemFolder,
      feedItemId,
      attachmentId: input.attachmentId,
      fileName,
      maxBytes: input.maxBytes,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (matched.kind !== "not-found") return matched;
  }
  return { kind: "not-found" };
}

async function inspectArchiveRoot(
  outDir: string,
): Promise<
  | { readonly kind: "ok"; readonly rootFolder: string }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable"; readonly reason: string }
> {
  const trimmed = outDir.trim();
  if (
    trimmed.length === 0 ||
    controlCharacterPattern.test(trimmed) ||
    loneSurrogatePattern.test(trimmed)
  ) {
    return {
      kind: "unavailable",
      reason: "Archive output folder must be a non-empty valid UTF-8 path.",
    };
  }
  const resolvedRoot = resolve(trimmed);
  try {
    const rootStat = await lstat(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      return {
        kind: "unavailable",
        reason: "Archive output folder must not be a symlink.",
      };
    }
    if (!rootStat.isDirectory()) {
      return {
        kind: "unavailable",
        reason: "Archive output folder is not a directory.",
      };
    }
    return { kind: "ok", rootFolder: resolvedRoot };
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : {
          kind: "unavailable",
          reason: `Could not inspect archive output folder ${resolvedRoot}.`,
        };
  }
}

export async function readArchivedAttachment(
  outDir: string,
  attachmentId: AttachmentId,
  options?: ArchivedAttachmentOptions,
): Promise<ArchivedAttachmentOutcome> {
  if (options?.signal?.aborted) {
    return unavailableArchive("Archived Attachment read was cancelled.");
  }
  const maxBytes = options?.maxBytes ?? defaultMaxArchivedBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return unavailableArchive(
      "Archived Attachment byte limit must be a non-negative integer.",
    );
  }
  const root = await inspectArchiveRoot(outDir);
  if (root.kind !== "ok") return root;
  const listed = await readDirectoryNames(root.rootFolder);
  if (listed.kind !== "ok") return listed;
  const feedItemFolders = listed.names
    .filter((name) => positiveIntegerFolderPattern.test(name))
    .toSorted((left, right) => Number(left) - Number(right));
  for (const feedItemFolderName of feedItemFolders) {
    const found = await scanFeedItemFolder({
      rootFolder: root.rootFolder,
      feedItemFolderName,
      attachmentId,
      maxBytes,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
    if (found.kind !== "not-found") return found;
  }
  return { kind: "not-found" };
}
