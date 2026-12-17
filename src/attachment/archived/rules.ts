import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AttachmentId, RuleCheck } from "../../portal/rules.ts";
import { FeedItemId } from "../../portal/rules.ts";

const defaultMaxArchivedBytes = 50 * 1024 * 1024;
const maxMetadataSummaryBytes = 4096;
const readChunkBytes = 64 * 1024;
const cancelledArchiveReason =
  "Archived Attachment read was cancelled. Repair: retry without an aborted signal.";
const controlCharacterPattern = /\p{Cc}/u;
const loneSurrogatePattern =
  /(?:^|[^\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?:$|[^\udc00-\udfff])/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

type ArchivedAttachmentOutcome =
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
  signal?: AbortSignal,
): Promise<DirectoryReadOutcome> {
  if (signal?.aborted) {
    return { kind: "unavailable", reason: cancelledArchiveReason };
  }
  try {
    const rawEntries = await readdir(folder, { encoding: "buffer" });
    if (signal?.aborted) {
      return { kind: "unavailable", reason: cancelledArchiveReason };
    }
    const names = rawEntries.map((rawEntry) => utf8Decoder.decode(rawEntry));
    return { kind: "ok", names: names.toSorted(codeUnitOrder) };
  } catch (error) {
    if (signal?.aborted) {
      return { kind: "unavailable", reason: cancelledArchiveReason };
    }
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : {
          kind: "unavailable",
          reason: `Could not read archived Attachment folder ${folder}. Repair: check read permissions and directory integrity for ${folder}.`,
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
      reason:
        "Archived Attachment path is not a regular file. Repair: replace the non-regular entry with the exported Attachment file.",
    };
  }
  if (stat.size > maxBytes) {
    return {
      kind: "unavailable",
      reason:
        "Archived Attachment exceeded the maximum read size. Repair: raise maxArchivedBytes or inspect the oversized archived file.",
    };
  }
  const hasher = createHash("sha256");
  const buffer = new Uint8Array(Math.min(readChunkBytes, maxBytes + 1));
  let totalBytes = 0;
  while (true) {
    if (signal?.aborted) {
      return { kind: "unavailable", reason: cancelledArchiveReason };
    }
    const toRead = Math.min(buffer.byteLength, maxBytes - totalBytes + 1);
    const step = await handle.read(buffer, 0, toRead, totalBytes);
    if (signal?.aborted) {
      return { kind: "unavailable", reason: cancelledArchiveReason };
    }
    if (step.bytesRead === 0) break;
    totalBytes += step.bytesRead;
    if (totalBytes > maxBytes) {
      return {
        kind: "unavailable",
        reason:
          "Archived Attachment exceeded the maximum read size. Repair: raise maxArchivedBytes or inspect the oversized archived file.",
      };
    }
    hasher.update(buffer.subarray(0, step.bytesRead));
  }
  if (totalBytes !== stat.size) {
    return {
      kind: "unavailable",
      reason:
        "Archived Attachment size changed during read. Repair: retry once the archive is stable.",
    };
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
          reason: `Could not read archived Attachment ${candidatePath}. Repair: check file permissions and ensure ${candidatePath} is a readable regular file.`,
        };
  } finally {
    if (handle !== null)
      await handle.close().catch((_error: unknown) => undefined);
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
      reason:
        "Archived Attachment metadata contained invalid UTF-8. Repair: rename or re-export the Attachment with valid UTF-8 names.",
    };
  }
  const encoded = utf8Encoder.encode(rawSummary);
  if (encoded.byteLength > maxMetadataSummaryBytes) {
    return {
      ok: false,
      reason:
        "Archived Attachment metadata summary exceeded byte limit. Repair: shorten or re-export the Attachment filename within the metadata limit.",
    };
  }
  try {
    return { ok: true, value: utf8Decoder.decode(encoded) };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return {
      ok: false,
      reason:
        "Archived Attachment metadata failed UTF-8 verification. Repair: re-export the Attachment with valid UTF-8 metadata.",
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
      "Archived Attachment path escaped its Feed item folder. Repair: re-export the Attachment inside its Feed item folder.",
    );
  }
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(candidatePath);
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : unavailableArchive(
          `Could not inspect archived Attachment ${candidatePath}. Repair: check permissions on ${candidatePath} and its parent folder.`,
        );
  }
  if (stat.isSymbolicLink()) {
    return unavailableArchive(
      "Archived Attachment path must not be a symlink. Repair: replace the symlink with a regular archived file.",
    );
  }
  if (!stat.isFile()) {
    return unavailableArchive(
      "Archived Attachment path is not a regular file. Repair: replace the non-regular entry with a regular archived file.",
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

type FeedItemFolderEntry = {
  readonly folderName: string;
  readonly feedItemId: FeedItemId;
};

function parseFeedItemFolders(
  names: readonly string[],
): readonly FeedItemFolderEntry[] {
  const entries: FeedItemFolderEntry[] = [];
  for (const name of names) {
    const parsed = FeedItemId.parse(name);
    if (!parsed.ok) continue;
    entries.push({ folderName: name, feedItemId: parsed.value });
  }
  return entries.toSorted(
    (left, right) => left.feedItemId.value - right.feedItemId.value,
  );
}

function resolveMaxArchivedBytes(
  options?: ArchivedAttachmentOptions,
): RuleCheck<number> {
  const maxBytes =
    options?.maxBytes === undefined
      ? defaultMaxArchivedBytes
      : options.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return {
      ok: false,
      reason:
        "Archived Attachment byte limit must be a non-negative integer. Repair: pass a non-negative safe integer for maxBytes.",
    };
  }
  return { ok: true, value: maxBytes };
}

async function inspectFeedItemFolder(
  itemFolder: string,
): Promise<
  | { readonly kind: "ok" }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable"; readonly reason: string }
> {
  try {
    const folderStat = await lstat(itemFolder);
    if (folderStat.isSymbolicLink()) {
      return {
        kind: "unavailable",
        reason:
          "Archived Attachment folder must not be a symlink. Repair: replace the symlink with a regular Feed item directory.",
      };
    }
    return folderStat.isDirectory() ? { kind: "ok" } : { kind: "not-found" };
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : {
          kind: "unavailable",
          reason: `Could not inspect Feed item folder ${itemFolder}. Repair: check permissions on ${itemFolder}.`,
        };
  }
}

async function scanFeedItemFolder(input: {
  readonly rootFolder: string;
  readonly entry: FeedItemFolderEntry;
  readonly attachmentId: AttachmentId;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}): Promise<ArchivedAttachmentOutcome> {
  if (input.signal?.aborted) return unavailableArchive(cancelledArchiveReason);
  const itemFolder = join(input.rootFolder, input.entry.folderName);
  const checked = await inspectFeedItemFolder(itemFolder);
  if (checked.kind !== "ok") return checked;
  const listed = await readDirectoryNames(itemFolder, input.signal);
  if (listed.kind !== "ok") return listed;
  const prefix = `${String(input.attachmentId.value)}-`;
  for (const fileName of listed.names) {
    if (input.signal?.aborted)
      return unavailableArchive(cancelledArchiveReason);
    if (!fileName.startsWith(prefix) || fileName.length <= prefix.length)
      continue;
    const matched = await readMatchedArchivedFile({
      itemFolder,
      feedItemId: input.entry.feedItemId.value,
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
  if (
    controlCharacterPattern.test(outDir) ||
    loneSurrogatePattern.test(outDir)
  ) {
    return {
      kind: "unavailable",
      reason:
        "Archive output folder must be a non-empty valid UTF-8 path. Repair: pass a valid UTF-8 archive folder path without control characters.",
    };
  }
  const trimmed = outDir.trim();
  if (trimmed.length === 0) {
    return {
      kind: "unavailable",
      reason:
        "Archive output folder must be a non-empty valid UTF-8 path. Repair: pass a non-empty archive folder path.",
    };
  }
  const resolvedRoot = resolve(trimmed);
  try {
    const rootStat = await lstat(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      return {
        kind: "unavailable",
        reason:
          "Archive output folder must not be a symlink. Repair: point outputFolder to a real archive directory instead of a symlink.",
      };
    }
    if (!rootStat.isDirectory()) {
      return {
        kind: "unavailable",
        reason:
          "Archive output folder is not a directory. Repair: point outputFolder to an archive directory.",
      };
    }
    return { kind: "ok", rootFolder: resolvedRoot };
  } catch (error) {
    return isNoEntryError(error)
      ? { kind: "not-found" }
      : {
          kind: "unavailable",
          reason: `Could not inspect archive output folder ${resolvedRoot}. Repair: check permissions on ${resolvedRoot}.`,
        };
  }
}

export async function readArchivedAttachment(
  outDir: string,
  attachmentId: AttachmentId,
  options?: ArchivedAttachmentOptions,
): Promise<ArchivedAttachmentOutcome> {
  const signal = options?.signal;
  if (signal?.aborted) return unavailableArchive(cancelledArchiveReason);
  const maxBytesCheck = resolveMaxArchivedBytes(options);
  if (!maxBytesCheck.ok) return unavailableArchive(maxBytesCheck.reason);
  const root = await inspectArchiveRoot(outDir);
  if (signal?.aborted) return unavailableArchive(cancelledArchiveReason);
  if (root.kind !== "ok") return root;
  const listed = await readDirectoryNames(root.rootFolder, signal);
  if (listed.kind !== "ok") return listed;
  for (const entry of parseFeedItemFolders(listed.names)) {
    const found = await scanFeedItemFolder({
      rootFolder: root.rootFolder,
      entry,
      attachmentId,
      maxBytes: maxBytesCheck.value,
      ...(signal === undefined ? {} : { signal }),
    });
    if (found.kind !== "not-found") return found;
  }
  return { kind: "not-found" };
}
