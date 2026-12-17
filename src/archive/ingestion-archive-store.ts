import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { readCauseCode } from "../portal/rules.ts";
import { ContentFingerprint } from "../mail/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

const noFollowFlag =
  typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const nonBlockFlag =
  typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
const readOnlySafeFlags = fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag;
const createExclusiveFlags =
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_WRONLY |
  noFollowFlag;
const ignorableDirSyncCodes = new Set(["EINVAL", "EBADF", "EISDIR"]);

type OpenHandle = Awaited<ReturnType<typeof open>>;

async function closeQuietly(handle: OpenHandle | null): Promise<void> {
  if (handle !== null)
    await handle.close().catch((_error: unknown) => undefined);
}

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

async function syncDirectory(dirPath: string): Promise<void> {
  let handle: OpenHandle | null = null;
  try {
    handle = await open(dirPath, fsConstants.O_RDONLY | noFollowFlag);
    await handle.sync();
  } catch (error) {
    if (ignorableDirSyncCodes.has(readCauseCode(error))) return;
    throw error;
  } finally {
    await closeQuietly(handle);
  }
}

async function inspectFolderEntry(
  folderPath: string,
): Promise<RuleCheck<"exists" | "missing">> {
  try {
    const stat = await lstat(folderPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return fail(
        `Archive directory ${folderPath} must be a real directory, not a symlink.`,
      );
    }
    return succeed("exists");
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ENOENT") return succeed("missing");
    return fail(`Could not inspect archive directory ${folderPath} (${code}).`);
  }
}

async function ensureRootFolder(outDir: string): Promise<RuleCheck<string>> {
  const inspected = await inspectFolderEntry(outDir);
  if (!inspected.ok) return inspected;
  if (inspected.value === "missing") {
    await mkdir(outDir, { recursive: true, mode: 0o700 });
    const created = await inspectFolderEntry(outDir);
    if (!created.ok) return created;
  }
  await chmod(outDir, 0o700);
  return succeed(await realpath(outDir));
}

async function ensureChildSegment(
  parentRealPath: string,
  segment: string,
): Promise<RuleCheck<string>> {
  const nextPath = join(parentRealPath, segment);
  const inspected = await inspectFolderEntry(nextPath);
  if (!inspected.ok) return inspected;
  if (inspected.value === "missing") {
    try {
      await mkdir(nextPath, { mode: 0o700 });
    } catch (mkdirError) {
      if (readCauseCode(mkdirError) !== "EEXIST") throw mkdirError;
    }
    const created = await inspectFolderEntry(nextPath);
    if (!created.ok) return created;
  }
  await chmod(nextPath, 0o700);
  return succeed(nextPath);
}

export async function buildArchiveFolder(
  outDir: string,
  relativeSegments: readonly string[] = [],
): Promise<RuleCheck<string>> {
  try {
    const rootReady = await ensureRootFolder(outDir);
    if (!rootReady.ok) return rootReady;
    let current = rootReady.value;
    for (const segment of relativeSegments) {
      const next = await ensureChildSegment(current, segment);
      if (!next.ok) return next;
      current = next.value;
    }
    return succeed(current);
  } catch (error) {
    return fail(
      `Could not prepare archive directory ${outDir} (${readCauseCode(error)}).`,
    );
  }
}

export async function checkArchiveFolderPath(
  outDir: string,
  relativeSegments: readonly string[],
): Promise<
  | { readonly kind: "ok"; readonly path: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly reason: string }
> {
  const rootCheck = await inspectFolderEntry(outDir);
  if (!rootCheck.ok) return { kind: "error", reason: rootCheck.reason };
  if (rootCheck.value === "missing") return { kind: "missing" };
  try {
    let current = await realpath(outDir);
    for (const segment of relativeSegments) {
      const nextPath = join(current, segment);
      const nextCheck = await inspectFolderEntry(nextPath);
      if (!nextCheck.ok) return { kind: "error", reason: nextCheck.reason };
      if (nextCheck.value === "missing") return { kind: "missing" };
      current = nextPath;
    }
    return { kind: "ok", path: current };
  } catch (error) {
    return {
      kind: "error",
      reason: `Could not inspect archive directory ${outDir} (${readCauseCode(error)}).`,
    };
  }
}

export async function checkArchivePathState(
  targetPath: string,
): Promise<
  | { readonly kind: "file" }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly reason: string }
> {
  try {
    const stat = await lstat(targetPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        kind: "error",
        reason: `Refusing non-regular or symlink archive path ${targetPath}.`,
      };
    }
    return { kind: "file" };
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    return {
      kind: "error",
      reason: `Could not inspect archive path ${targetPath} (${code}).`,
    };
  }
}

export async function checkArchivePath(targetPath: string): Promise<boolean> {
  return (await checkArchivePathState(targetPath)).kind === "file";
}

export async function readArchiveJson(
  targetPath: string,
  maxBytes: number,
): Promise<
  | { readonly kind: "found"; readonly value: unknown }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly reason: string }
> {
  const inspected = await checkArchivePathState(targetPath);
  if (inspected.kind !== "file") return inspected;

  let handle: OpenHandle | null = null;
  try {
    handle = await open(targetPath, readOnlySafeFlags);
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return {
        kind: "error",
        reason: `Archive path ${targetPath} is not a regular file.`,
      };
    }
    if (fdStat.size > maxBytes) {
      return {
        kind: "error",
        reason: `Archive path ${targetPath} exceeds ${String(maxBytes)} bytes.`,
      };
    }
    const text = await handle.readFile({ encoding: "utf8" });
    const parsed: unknown = JSON.parse(text);
    return { kind: "found", value: parsed };
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    return {
      kind: "error",
      reason: `Could not read archive JSON at ${targetPath} (${code}).`,
    };
  } finally {
    await closeQuietly(handle);
  }
}

export async function writeArchiveJson(options: {
  readonly outDir: string;
  readonly relativeSegments: readonly string[];
  readonly fileName: string;
  readonly payload: unknown;
  readonly maxBytes?: number;
}): Promise<RuleCheck<string>> {
  const serialized = `${JSON.stringify(options.payload, null, 2)}\n`;
  if (
    options.maxBytes !== undefined &&
    Buffer.byteLength(serialized, "utf8") > options.maxBytes
  ) {
    return fail(
      `Archive JSON ${options.fileName} exceeds ${String(options.maxBytes)} bytes.`,
    );
  }
  const ready = await buildArchiveFolder(
    options.outDir,
    options.relativeSegments,
  );
  if (!ready.ok) return ready;

  const parent = ready.value;
  const targetPath = join(parent, options.fileName);

  const existing = await checkArchivePathState(targetPath);
  if (existing.kind === "error") return fail(existing.reason);

  const tempPath = join(
    parent,
    `.${basename(targetPath)}.tmp-${String(process.pid)}-${randomUUID()}`,
  );
  let handle: OpenHandle | null = null;
  try {
    handle = await open(tempPath, createExclusiveFlags, 0o600);
    await handle.writeFile(serialized, "utf8");
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, targetPath);
    await syncDirectory(parent);
    return succeed(targetPath);
  } catch (error) {
    await closeQuietly(handle);
    await unlink(tempPath).catch((_error: unknown) => undefined);
    return fail(
      `Could not write archive JSON ${targetPath} (${readCauseCode(error)}).`,
    );
  }
}

export async function readArchiveFingerprint(
  stagingPath: string,
  maxBytes: number,
): Promise<
  RuleCheck<{
    readonly bytes: number;
    readonly fingerprint: ContentFingerprint;
  }>
> {
  let handle: OpenHandle | null = null;
  try {
    handle = await open(stagingPath, readOnlySafeFlags);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return fail("Staged attachment path is not a regular file.");
    }
    if (stat.size > maxBytes) {
      return fail(
        `Staged attachment exceeds byte limit (${String(stat.size)} > ${String(maxBytes)}).`,
      );
    }
    const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1));
    const hash = createHash("sha256");
    let totalBytes = 0;
    while (true) {
      const toRead = Math.min(chunk.length, maxBytes - totalBytes + 1);
      const { bytesRead } = await handle.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return fail("Staged attachment exceeded byte limit during hashing.");
      }
      hash.update(chunk.subarray(0, bytesRead));
    }
    const parsed = ContentFingerprint.parse(hash.digest("hex"));
    if (!parsed.ok) return parsed;
    return succeed({ bytes: totalBytes, fingerprint: parsed.value });
  } catch (error) {
    return fail(
      `Could not read staged attachment ${stagingPath} (${readCauseCode(error)}).`,
    );
  } finally {
    await closeQuietly(handle);
  }
}

async function copyHandleBytes(
  sourceHandle: OpenHandle,
  targetHandle: OpenHandle,
  blobPath: string,
  expectedBytes: number,
  fingerprint: ContentFingerprint,
): Promise<RuleCheck<true>> {
  const buffer = Buffer.alloc(64 * 1024);
  const hash = createHash("sha256");
  let totalBytes = 0;
  while (true) {
    const { bytesRead } = await sourceHandle.read(
      buffer,
      0,
      buffer.length,
      null,
    );
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > expectedBytes) {
      return fail(
        `Staged payload exceeded ${String(expectedBytes)} bytes for ${blobPath}.`,
      );
    }
    hash.update(buffer.subarray(0, bytesRead));
    let offset = 0;
    while (offset < bytesRead) {
      const { bytesWritten } = await targetHandle.write(
        buffer,
        offset,
        bytesRead - offset,
      );
      if (bytesWritten <= 0) {
        return fail(`Short write while staging WORM CAS blob ${blobPath}.`);
      }
      offset += bytesWritten;
    }
  }
  return totalBytes === expectedBytes &&
    hash.digest("hex") === fingerprint.value
    ? succeed(true)
    : fail(`Staged payload changed before commit of ${blobPath}.`);
}

export async function checkArchivePayload(
  blobPath: string,
  expectedBytes: number,
  fingerprint: ContentFingerprint,
): Promise<RuleCheck<true>> {
  const verified = await readArchiveFingerprint(
    blobPath,
    Math.max(expectedBytes, 1),
  );
  if (
    !verified.ok ||
    verified.value.bytes !== expectedBytes ||
    verified.value.fingerprint.value !== fingerprint.value
  ) {
    return fail(
      `Existing CAS blob ${blobPath} is corrupt or truncated and does not match expected fingerprint ${fingerprint.value}.`,
    );
  }
  return succeed(true);
}

async function linkArchivePayload(
  tempPath: string,
  blobPath: string,
  blobsDir: string,
  expectedBytes: number,
  fingerprint: ContentFingerprint,
): Promise<
  RuleCheck<{ readonly blobPath: string; readonly written: boolean }>
> {
  try {
    await link(tempPath, blobPath);
    await syncDirectory(blobsDir);
    return succeed({ blobPath, written: true });
  } catch (linkError) {
    const linkCode = readCauseCode(linkError);
    if (linkCode === "EEXIST") {
      const safeExisting = await checkArchivePath(blobPath);
      if (!safeExisting) {
        return fail(
          `Existing CAS blob path ${blobPath} is not a regular file.`,
        );
      }
      const verified = await checkArchivePayload(
        blobPath,
        expectedBytes,
        fingerprint,
      );
      if (!verified.ok) return verified;
      try {
        await syncDirectory(blobsDir);
      } catch (syncError) {
        return fail(
          `Could not sync CAS directory ${blobsDir} (${readCauseCode(syncError)}). Repair: check archive directory permissions and disk health, then rerun.`,
        );
      }
      return succeed({ blobPath, written: false });
    }
    return fail(`Could not commit WORM CAS blob ${blobPath} (${linkCode}).`);
  }
}

export async function storeArchivePayload(options: {
  readonly outDir: string;
  readonly stagingPath: string;
  readonly expectedBytes: number;
  readonly fingerprint: ContentFingerprint;
}): Promise<
  RuleCheck<{ readonly blobPath: string; readonly written: boolean }>
> {
  const ready = await buildArchiveFolder(options.outDir, ["blobs", "sha256"]);
  if (!ready.ok) return ready;

  const blobsDir = ready.value;
  const blobPath = join(blobsDir, options.fingerprint.value);
  const tempPath = join(
    blobsDir,
    `.${options.fingerprint.value}.tmp-${String(process.pid)}-${randomUUID()}`,
  );
  let sourceHandle: OpenHandle | null = null;
  let targetHandle: OpenHandle | null = null;
  try {
    targetHandle = await open(tempPath, createExclusiveFlags, 0o600);
    sourceHandle = await open(options.stagingPath, readOnlySafeFlags);
    const sourceStat = await sourceHandle.stat();
    if (!sourceStat.isFile()) {
      return fail(
        `Staged payload ${options.stagingPath} is not a regular file.`,
      );
    }
    const copied = await copyHandleBytes(
      sourceHandle,
      targetHandle,
      blobPath,
      options.expectedBytes,
      options.fingerprint,
    );
    if (!copied.ok) return copied;
    await targetHandle.chmod(0o600);
    await targetHandle.sync();
    await targetHandle.close();
    targetHandle = null;
    await sourceHandle.close();
    sourceHandle = null;
    return await linkArchivePayload(
      tempPath,
      blobPath,
      blobsDir,
      options.expectedBytes,
      options.fingerprint,
    );
  } catch (error) {
    return fail(
      `Could not commit WORM CAS blob ${blobPath} (${readCauseCode(error)}).`,
    );
  } finally {
    await closeQuietly(targetHandle);
    await closeQuietly(sourceHandle);
    await unlink(tempPath).catch((_error: unknown) => undefined);
  }
}
