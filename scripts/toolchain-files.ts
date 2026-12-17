import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

const CHUNK_BYTES = 16_384;

export type BoundedUtf8Read =
  | { readonly kind: "text"; readonly content: string }
  | { readonly kind: "binary" }
  | { readonly kind: "directory" }
  | { readonly kind: "too-large"; readonly size: number }
  | { readonly kind: "unreadable"; readonly reason: string };

export type OptionalFileRead =
  | { readonly kind: "ok"; readonly content: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly reason: string };

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0]?.trim() ?? message;
}

function closeFdQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // Platform: POSIX closeSync errors on an already-failed descriptor cannot be recovered.
  }
}

function readChunksBounded(
  fd: number,
  maxBytes: number,
):
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "too-large"; readonly size: number } {
  const limit = maxBytes + 1;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < limit) {
    const chunkSize = Math.min(CHUNK_BYTES, limit - total);
    const chunk = Buffer.allocUnsafe(chunkSize);
    const bytesRead = readSync(fd, chunk, 0, chunkSize, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > maxBytes) return { kind: "too-large", size: total };
  }
  return { kind: "ok", bytes: Buffer.concat(chunks, total) };
}

export function readBoundedUtf8(
  fullPath: string,
  maxBytes: number,
): BoundedUtf8Read {
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = fstatSync(fd);
    if (stats.isDirectory()) return { kind: "directory" };
    if (!stats.isFile())
      return { kind: "unreadable", reason: "not a regular file" };
    const result = readChunksBounded(fd, maxBytes);
    if (result.kind === "too-large") return result;
    if (result.bytes.includes(0)) return { kind: "binary" };
    return {
      kind: "text",
      content: new TextDecoder("utf-8", { fatal: true }).decode(result.bytes),
    };
  } catch (error) {
    return { kind: "unreadable", reason: firstLine(error) };
  } finally {
    closeFdQuietly(fd);
  }
}

export function readOptionalFile(path: string): OptionalFileRead {
  try {
    return { kind: "ok", content: readFileSync(path, "utf8") };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      Reflect.get(error, "code") === "ENOENT"
    )
      return { kind: "missing" };
    return { kind: "unreadable", reason: firstLine(error) };
  }
}

export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function readFailureMessage(
  read: BoundedUtf8Read,
  maxBytes: number,
): string {
  switch (read.kind) {
    case "too-large":
      return `exceeds the ${String(maxBytes)}-byte limit`;
    case "binary":
      return "contains binary data";
    case "unreadable":
      return read.reason;
    case "directory":
      return "is a directory";
    case "text":
      return "";
  }
}

export function unreadableFileRepair(file: string): string {
  return `make ${file} a readable regular file (check its permissions and file type), then rerun.`;
}

export type BoundedTextFile = {
  readonly file: string;
  readonly content: string;
  readonly readError?: string | undefined;
};

export async function loadBoundedFiles(
  root: string,
  patterns: readonly string[],
  maxBytes: number,
  options: { readonly dot?: boolean; readonly skipNodeModules?: boolean },
): Promise<readonly BoundedTextFile[]> {
  if (!isFolder(root)) return [];
  const loaded: BoundedTextFile[] = [];
  for (const pattern of patterns) {
    const files = await Array.fromAsync(
      new Bun.Glob(pattern).scan({
        cwd: root,
        dot: options.dot ?? false,
        onlyFiles: false,
      }),
    );
    const filtered =
      options.skipNodeModules === true
        ? files.filter((path) => !path.split("/").includes("node_modules"))
        : files;
    for (const file of filtered.toSorted()) {
      const read = readBoundedUtf8(join(root, file), maxBytes);
      if (read.kind === "directory") continue;
      loaded.push(
        read.kind === "text"
          ? { file, content: read.content }
          : {
              file,
              content: "",
              readError: readFailureMessage(read, maxBytes),
            },
      );
    }
  }
  return loaded;
}
