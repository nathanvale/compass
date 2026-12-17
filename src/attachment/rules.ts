import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readCauseCode } from "../portal/rules.ts";
import type { AttachmentId, DownloadPath, RuleCheck } from "../portal/rules.ts";

export { readArchivedAttachment } from "./archived/rules.ts";

const maxAttachmentNameLength = 120;
const controlCharacterPattern = /\p{Cc}/u;

type AttachmentPathCheck =
  | {
      readonly kind: "already-present";
      readonly outputFolder: string;
      readonly outputPath: string;
    }
  | {
      readonly kind: "missing";
      readonly outputFolder: string;
      readonly outputPath: string;
    }
  | { readonly kind: "path-refused"; readonly reason: string };

function readQueryName(downloadPath: DownloadPath): string {
  try {
    const resolved = new URL(downloadPath.value, "https://compass.invalid");
    for (const key of ["fileName", "filename", "name"]) {
      const value = resolved.searchParams.get(key);
      if (value !== null && value.trim().length > 0) return value;
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return "";
  }
  return "";
}

function cleanAttachmentName(
  rawName: string | undefined,
  downloadPath: DownloadPath,
): string {
  const source =
    rawName !== undefined && rawName.trim().length > 0
      ? rawName
      : readQueryName(downloadPath);
  const replaced = source
    .replace(/\p{Cc}/gu, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/-+$/, "")
    .slice(0, maxAttachmentNameLength);
  return replaced.length > 0 ? replaced : "attachment";
}

function inspectNearestFolder(resolvedFolder: string): RuleCheck<string> {
  let current = resolvedFolder;
  while (true) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current, { throwIfNoEntry: false });
    } catch (error) {
      return {
        ok: false,
        reason: `Could not inspect output folder ${current} (${readCauseCode(error)}).`,
      };
    }
    if (stat !== undefined) {
      if (stat.isSymbolicLink())
        return { ok: false, reason: "Output folder must not be a symlink." };
      if (!stat.isDirectory())
        return { ok: false, reason: "Output folder path is not a directory." };
      return { ok: true, value: resolvedFolder };
    }
    const parent = dirname(current);
    if (parent === current)
      return {
        ok: false,
        reason: `Could not resolve parent folder for ${resolvedFolder}.`,
      };
    current = parent;
  }
}

export function checkAttachmentFolder(rawFolder: string): RuleCheck<string> {
  const trimmed = rawFolder.trim();
  if (trimmed.length === 0 || controlCharacterPattern.test(trimmed))
    return {
      ok: false,
      reason: "Output folder must be a non-empty valid path.",
    };
  return inspectNearestFolder(resolve(trimmed));
}

export function checkAttachmentPath(
  rawFolder: string,
  attachmentId: AttachmentId,
  downloadPath: DownloadPath,
  name?: string,
): AttachmentPathCheck {
  const folderCheck = checkAttachmentFolder(rawFolder);
  if (!folderCheck.ok)
    return { kind: "path-refused", reason: folderCheck.reason };
  const safeName = cleanAttachmentName(name, downloadPath);
  const outputPath = join(
    folderCheck.value,
    `${String(attachmentId.value)}-${safeName}`,
  );
  if (dirname(outputPath) !== folderCheck.value)
    return {
      kind: "path-refused",
      reason: "Attachment filename escaped the output folder.",
    };
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(outputPath, { throwIfNoEntry: false });
  } catch (error) {
    return {
      kind: "path-refused",
      reason: `Could not inspect attachment path ${outputPath} (${readCauseCode(error)}).`,
    };
  }
  if (stat === undefined)
    return { kind: "missing", outputFolder: folderCheck.value, outputPath };
  if (stat.isSymbolicLink())
    return {
      kind: "path-refused",
      reason: "Target attachment path must not be a symlink.",
    };
  if (!stat.isFile())
    return {
      kind: "path-refused",
      reason: "Target attachment path is not a regular file.",
    };
  return {
    kind: "already-present",
    outputFolder: folderCheck.value,
    outputPath,
  };
}

export function readAttachmentState(outputPath: string): boolean {
  try {
    const stat = lstatSync(outputPath, { throwIfNoEntry: false });
    return stat !== undefined && !stat.isSymbolicLink() && stat.isFile();
  } catch (error) {
    if (readCauseCode(error) === "UNKNOWN") throw error;
    return false;
  }
}

export function buildAttachmentFolder(
  resolvedFolder: string,
): RuleCheck<string> {
  const check = inspectNearestFolder(resolvedFolder);
  if (!check.ok) return check;
  try {
    mkdirSync(resolvedFolder, { recursive: true });
    const stat = lstatSync(resolvedFolder);
    if (stat.isSymbolicLink())
      return { ok: false, reason: "Output folder must not be a symlink." };
    if (!stat.isDirectory())
      return { ok: false, reason: "Output folder path is not a directory." };
    return { ok: true, value: resolvedFolder };
  } catch (error) {
    return {
      ok: false,
      reason: `Could not prepare output folder ${resolvedFolder} (${readCauseCode(error)}).`,
    };
  }
}
