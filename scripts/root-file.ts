import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";

export function errorCodeOf(error: unknown): unknown {
  return Reflect.get(Object(error), "code");
}

export function errorCauseOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseJsonObject(
  text: string,
):
  | { readonly ok: true; readonly value: object }
  | { readonly ok: false; readonly cause: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, cause: `invalid JSON (${errorCauseOf(error)})` };
  }
  if (parsed === null)
    return { ok: false, cause: "root is null instead of a JSON object" };
  if (Array.isArray(parsed))
    return { ok: false, cause: "root is an array instead of a JSON object" };
  if (typeof parsed !== "object")
    return {
      ok: false,
      cause: `root is ${typeof parsed} instead of a JSON object`,
    };
  return { ok: true, value: parsed };
}

export function assertInsideRoot(
  realRoot: string,
  target: string,
  label: string,
  rerun: string,
): void {
  const realTarget = realpathSync(target);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`))
    throw new Error(
      `${label} resolves outside ${realRoot}. Repair: remove any symbolic link leaving the repository root, then run ${rerun} again.`,
    );
}

function assertParentInsideRoot(
  realRoot: string,
  full: string,
  label: string,
  rerun: string,
): void {
  const parent = dirname(full);
  try {
    assertInsideRoot(realRoot, parent, label, rerun);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return;
    throw error;
  }
}

export function openRootFile(options: {
  readonly realRoot: string;
  readonly full: string;
  readonly label: string;
  readonly flags: number;
  readonly rerun: string;
  readonly mode?: number | undefined;
}): { readonly fd: number; readonly mode: number } {
  const { realRoot, full, label, flags, rerun, mode } = options;
  assertParentInsideRoot(realRoot, full, label, rerun);
  let fd: number;
  try {
    fd =
      mode === undefined
        ? openSync(full, flags | constants.O_NOFOLLOW)
        : openSync(full, flags | constants.O_NOFOLLOW, mode);
  } catch (error) {
    if (errorCodeOf(error) === "ELOOP")
      throw new Error(
        `${label} is a symbolic link and will not be followed. Repair: replace ${label} with a regular file, then run ${rerun} again.`,
        { cause: error },
      );
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile())
      throw new Error(
        `${label} is not a regular file. Repair: replace ${label} with a regular file, then run ${rerun} again.`,
      );
    if (stats.nlink !== 1)
      throw new Error(
        `${label} has ${stats.nlink} hard links, not an unshared regular file. Repair: replace ${label} with a single file, then run ${rerun} again.`,
      );
    return { fd, mode: stats.mode };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function readRootFile(
  root: string,
  path: string,
  rerun: string,
): { readonly bytes: Buffer; readonly mode: number } | undefined {
  const realRoot = realpathSync(root);
  let opened: { readonly fd: number; readonly mode: number };
  try {
    opened = openRootFile({
      realRoot,
      full: join(root, path),
      label: path,
      flags: constants.O_RDONLY,
      rerun,
    });
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return undefined;
    throw error;
  }
  try {
    return { bytes: readFileSync(opened.fd), mode: opened.mode };
  } finally {
    closeSync(opened.fd);
  }
}

function inspectTargetMode(options: {
  readonly realRoot: string;
  readonly full: string;
  readonly label: string;
  readonly create: boolean;
  readonly rerun: string;
}): number {
  try {
    const opened = openRootFile({
      realRoot: options.realRoot,
      full: options.full,
      label: options.label,
      flags: constants.O_RDONLY,
      rerun: options.rerun,
    });
    closeSync(opened.fd);
    return opened.mode & 0o777;
  } catch (error) {
    if (options.create && errorCodeOf(error) === "ENOENT") return 0o644;
    throw error;
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw error;
  }
}

export function writeRootText(options: {
  readonly realRoot: string;
  readonly full: string;
  readonly label: string;
  readonly content: string;
  readonly create?: boolean;
  readonly rerun: string;
}): void {
  const { realRoot, full, label, content, create = false, rerun } = options;
  const keptMode = inspectTargetMode({ realRoot, full, label, create, rerun });
  const parent = dirname(full);
  assertInsideRoot(realRoot, parent, label, rerun);
  const tempPath = join(
    parent,
    `.${basename(full)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const tempFd = openSync(
    tempPath,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    keptMode,
  );
  try {
    try {
      writeFileSync(tempFd, content);
      fchmodSync(tempFd, keptMode);
      if ((fstatSync(tempFd).mode & 0o777) !== keptMode)
        throw new Error(
          `${label} did not retain file mode ${keptMode.toString(8)} after rewrite. Repair: check permissions on ${label}, then run ${rerun} again.`,
        );
    } finally {
      closeSync(tempFd);
    }
    inspectTargetMode({ realRoot, full, label, create, rerun });
    assertInsideRoot(realRoot, parent, label, rerun);
    renameSync(tempPath, full);
  } catch (error) {
    unlinkQuiet(tempPath);
    throw error;
  }
}
