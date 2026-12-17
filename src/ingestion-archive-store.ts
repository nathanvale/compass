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
import { readCauseCode } from "./mail-attachment.ts";
import { ContentFingerprint } from "./mail-config.ts";
import type { RuleCheck } from "./rules.ts";

const noFollowFlag =
  typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const ignorableDirSyncCodes = new Set(["EINVAL", "EBADF", "EISDIR"]);

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

export function limitArchiveText(input: string, maxCodeUnits: number): string {
  if (input.length <= maxCodeUnits) return input;
  let result = "";
  for (const character of input) {
    if (result.length + character.length > maxCodeUnits) break;
    result += character;
  }
  return result;
}

async function syncDirectory(dirPath: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(dirPath, fsConstants.O_RDONLY | noFollowFlag);
    await handle.sync();
  } catch (error) {
    if (ignorableDirSyncCodes.has(readCauseCode(error))) {
      return;
    }
    throw error;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

async function ensureRootFolder(outDir: string): Promise<RuleCheck<string>> {
  let exists = true;
  try {
    const stat = await lstat(outDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return fail(
        `Archive directory ${outDir} must be a real directory, not a symlink.`,
      );
    }
  } catch (error) {
    const code = readCauseCode(error);
    if (code !== "ENOENT") {
      return fail(`Could not inspect archive directory ${outDir} (${code}).`);
    }
    exists = false;
  }

  if (!exists) {
    await mkdir(outDir, { recursive: true, mode: 0o700 });
    const created = await lstat(outDir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      return fail(
        `Archive directory ${outDir} must be a real directory, not a symlink.`,
      );
    }
  }
  await chmod(outDir, 0o700);
  return succeed(await realpath(outDir));
}

async function ensureChildSegment(
  parentRealPath: string,
  segment: string,
): Promise<RuleCheck<string>> {
  const nextPath = join(parentRealPath, segment);
  let exists = true;
  try {
    const stat = await lstat(nextPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return fail(
        `Archive directory ${nextPath} must be a real directory, not a symlink.`,
      );
    }
  } catch (error) {
    const code = readCauseCode(error);
    if (code !== "ENOENT") {
      return fail(`Could not inspect archive directory ${nextPath} (${code}).`);
    }
    exists = false;
  }

  if (!exists) {
    try {
      await mkdir(nextPath, { mode: 0o700 });
    } catch (mkdirError) {
      if (readCauseCode(mkdirError) !== "EEXIST") throw mkdirError;
    }
    const created = await lstat(nextPath);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      return fail(
        `Archive directory ${nextPath} must be a real directory, not a symlink.`,
      );
    }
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
  try {
    const rootStat = await lstat(outDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        kind: "error",
        reason: `Archive directory ${outDir} must be a real directory, not a symlink.`,
      };
    }
    let current = await realpath(outDir);
    for (const segment of relativeSegments) {
      const nextPath = join(current, segment);
      const stat = await lstat(nextPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return {
          kind: "error",
          reason: `Archive directory ${nextPath} must be a real directory, not a symlink.`,
        };
      }
      current = nextPath;
    }
    return { kind: "ok", path: current };
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    return {
      kind: "error",
      reason: `Could not inspect archive directory ${outDir} (${code}).`,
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

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(targetPath, fsConstants.O_RDONLY | noFollowFlag);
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
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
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
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      tempPath,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        noFollowFlag,
      0o600,
    );
    await handle.writeFile(serialized, "utf8");
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, targetPath);
    await syncDirectory(parent);
    return succeed(targetPath);
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tempPath).catch(() => undefined);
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
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(stagingPath, fsConstants.O_RDONLY | noFollowFlag);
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
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

async function copyHandleBytes(
  sourceHandle: Awaited<ReturnType<typeof open>>,
  targetHandle: Awaited<ReturnType<typeof open>>,
  blobPath: string,
): Promise<RuleCheck<true>> {
  const buffer = Buffer.alloc(64 * 1024);
  while (true) {
    const { bytesRead } = await sourceHandle.read(
      buffer,
      0,
      buffer.length,
      null,
    );
    if (bytesRead === 0) return succeed(true);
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
}

async function linkArchivePayload(
  tempPath: string,
  blobPath: string,
  blobsDir: string,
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
  let sourceHandle: Awaited<ReturnType<typeof open>> | null = null;
  let targetHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    targetHandle = await open(
      tempPath,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        noFollowFlag,
      0o600,
    );
    sourceHandle = await open(
      options.stagingPath,
      fsConstants.O_RDONLY | noFollowFlag,
    );
    const copied = await copyHandleBytes(sourceHandle, targetHandle, blobPath);
    if (!copied.ok) return copied;
    await targetHandle.chmod(0o600);
    await targetHandle.sync();
    await targetHandle.close();
    targetHandle = null;
    await sourceHandle.close();
    sourceHandle = null;
    return await linkArchivePayload(tempPath, blobPath, blobsDir);
  } catch (error) {
    return fail(
      `Could not commit WORM CAS blob ${blobPath} (${readCauseCode(error)}).`,
    );
  } finally {
    if (targetHandle !== null) {
      await targetHandle.close().catch(() => undefined);
    }
    if (sourceHandle !== null) {
      await sourceHandle.close().catch(() => undefined);
    }
    await unlink(tempPath).catch(() => undefined);
  }
}
