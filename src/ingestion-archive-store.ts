import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readCauseCode } from "./mail-attachment.ts";
import { ContentFingerprint } from "./mail-config.ts";
import type { RuleCheck } from "./rules.ts";

const noFollowFlag =
  typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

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
  } catch {
    return;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

export async function buildArchiveFolder(
  dirPath: string,
): Promise<RuleCheck<string>> {
  try {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    const stat = await lstat(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return fail(
        `Archive directory ${dirPath} must be a real directory, not a symlink.`,
      );
    }
    await chmod(dirPath, 0o700);
    return succeed(dirPath);
  } catch (error) {
    return fail(
      `Could not prepare archive directory ${dirPath} (${readCauseCode(error)}).`,
    );
  }
}

export async function checkArchivePath(targetPath: string): Promise<boolean> {
  try {
    const stat = await lstat(targetPath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

export async function readArchiveJson(
  targetPath: string,
  maxBytes: number,
): Promise<
  | { readonly kind: "found"; readonly value: unknown }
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
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    return {
      kind: "error",
      reason: `Could not inspect archive path ${targetPath} (${code}).`,
    };
  }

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

export async function writeArchiveJson(
  targetPath: string,
  payload: unknown,
): Promise<RuleCheck<string>> {
  const parent = dirname(targetPath);
  const ready = await buildArchiveFolder(parent);
  if (!ready.ok) return ready;

  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return fail(
        `Refusing to overwrite symlink or non-regular path ${targetPath}.`,
      );
    }
  } catch (error) {
    const code = readCauseCode(error);
    if (code !== "ENOENT") {
      return fail(`Could not inspect ${targetPath} (${code}).`);
    }
  }

  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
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
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(tempPath, 0o600);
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

export async function storeArchivePayload(options: {
  readonly blobsDir: string;
  readonly stagingPath: string;
  readonly fingerprint: ContentFingerprint;
}): Promise<
  RuleCheck<{ readonly blobPath: string; readonly written: boolean }>
> {
  const ready = await buildArchiveFolder(options.blobsDir);
  if (!ready.ok) return ready;

  const blobPath = join(options.blobsDir, options.fingerprint.value);
  let sourceHandle: Awaited<ReturnType<typeof open>> | null = null;
  let targetHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    targetHandle = await open(
      blobPath,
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
    const buffer = Buffer.alloc(64 * 1024);
    while (true) {
      const { bytesRead } = await sourceHandle.read(
        buffer,
        0,
        buffer.length,
        null,
      );
      if (bytesRead === 0) break;
      await targetHandle.write(buffer, 0, bytesRead);
    }
    await targetHandle.sync();
    await targetHandle.close();
    targetHandle = null;
    await sourceHandle.close();
    sourceHandle = null;
    await chmod(blobPath, 0o600);
    await syncDirectory(options.blobsDir);
    return succeed({ blobPath, written: true });
  } catch (error) {
    const code = readCauseCode(error);
    if (targetHandle !== null) {
      await targetHandle.close().catch(() => undefined);
    }
    if (sourceHandle !== null) {
      await sourceHandle.close().catch(() => undefined);
    }
    if (code === "EEXIST") {
      const safeExisting = await checkArchivePath(blobPath);
      if (!safeExisting) {
        return fail(
          `Existing CAS blob path ${blobPath} is not a regular file.`,
        );
      }
      return succeed({ blobPath, written: false });
    }
    await unlink(blobPath).catch(() => undefined);
    return fail(`Could not commit WORM CAS blob ${blobPath} (${code}).`);
  }
}
