import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { MailMessage, MailSource } from "./mail-attachment.ts";
import { readContentFingerprint, readCauseCode } from "./mail-attachment.ts";
import type { MailConfig } from "./mail-config.ts";
import { SourceMessageId } from "./mail-config.ts";
import { readFolderMailMessage } from "./mail-message.ts";

const maxEmlBytes = 50 * 1024 * 1024;
const emlPrefix = "eml:";

type FolderProviderConfig = Extract<
  MailConfig["provider"],
  { readonly kind: "eml-folder" }
>;

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<
  | { readonly ok: true; readonly bytes: Buffer; readonly mtimeMs: number }
  | { readonly ok: false; readonly code: string; readonly reason: string }
> {
  if (signal.aborted) {
    return { ok: false, code: "ABORTED", reason: "Operation was aborted." };
  }
  let statResult: Awaited<ReturnType<typeof lstat>>;
  try {
    statResult = await lstat(filePath);
  } catch (error) {
    const code = readCauseCode(error);
    return {
      ok: false,
      code,
      reason: `Could not inspect ${filePath} (${code}).`,
    };
  }
  if (statResult.isSymbolicLink() || !statResult.isFile()) {
    return {
      ok: false,
      code: "ELOOP",
      reason: `Refusing non-regular or symlink entry ${filePath}.`,
    };
  }
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined = undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return {
        ok: false,
        code: "EINVAL",
        reason: `${filePath} is not a regular file.`,
      };
    }
    if (fdStat.size > maxBytes) {
      return {
        ok: false,
        code: "EFBIG",
        reason: `${filePath} exceeds ${String(maxBytes)} bytes.`,
      };
    }
    if (signal.aborted) {
      return { ok: false, code: "ABORTED", reason: "Operation was aborted." };
    }
    const bytes = await handle.readFile();
    return { ok: true, bytes, mtimeMs: Math.floor(fdStat.mtimeMs) };
  } catch (error) {
    const code = readCauseCode(error);
    return { ok: false, code, reason: `Could not read ${filePath} (${code}).` };
  } finally {
    if (handle !== undefined) await handle.close();
  }
}

type FolderEntryOutcome =
  | { readonly kind: "aborted"; readonly reason: string }
  | { readonly kind: "skip" }
  | { readonly kind: "message"; readonly message: MailMessage }
  | {
      readonly kind: "failure";
      readonly failure: {
        readonly sourceMessageId: SourceMessageId;
        readonly reason: string;
        readonly code: string;
      };
    };

async function readFolderEntry(options: {
  readonly folderPath: string;
  readonly filename: string;
  readonly effectiveSinceMs: number;
  readonly untilMs: number;
  readonly signal: AbortSignal;
}): Promise<FolderEntryOutcome> {
  if (options.signal.aborted) {
    return { kind: "aborted", reason: "Mail folder read was aborted." };
  }
  const sourceId = SourceMessageId.parse(
    `${emlPrefix}${encodeURIComponent(options.filename)}`,
  );
  if (!sourceId.ok) {
    const fallbackHash = createHash("sha256")
      .update(options.filename)
      .digest("hex")
      .slice(0, 16);
    const fallbackId = SourceMessageId.parse(
      `${emlPrefix}invalid-${fallbackHash}`,
    );
    if (!fallbackId.ok) {
      return { kind: "aborted", reason: sourceId.reason };
    }
    return {
      kind: "failure",
      failure: {
        sourceMessageId: fallbackId.value,
        reason: `Could not encode EML filename ${options.filename}: ${sourceId.reason}`,
        code: "EML_FILENAME_INVALID",
      },
    };
  }
  const readResult = await readBoundedRegularFile(
    join(options.folderPath, options.filename),
    maxEmlBytes,
    options.signal,
  );
  if (!readResult.ok) {
    if (readResult.code === "ABORTED") {
      return { kind: "aborted", reason: readResult.reason };
    }
    return {
      kind: "failure",
      failure: {
        sourceMessageId: sourceId.value,
        reason: readResult.reason,
        code: readResult.code,
      },
    };
  }
  const parsed = readFolderMailMessage({
    sourceMessageId: sourceId.value,
    rawText: readResult.bytes.toString("utf8"),
    fallbackMtimeMs: readResult.mtimeMs,
  });
  if (parsed === null) {
    return {
      kind: "failure",
      failure: {
        sourceMessageId: sourceId.value,
        reason: `Could not parse EML message ${options.filename}.`,
        code: "EML_PARSE_FAILED",
      },
    };
  }
  const ms = parsed.message.internalDateMs.value;
  return ms >= options.effectiveSinceMs && ms < options.untilMs
    ? { kind: "message", message: parsed.message }
    : { kind: "skip" };
}

async function writeSafeAttachmentFile(
  outputPath: string,
  bytes: Buffer,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined = undefined;
  try {
    handle = await open(
      outputPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_TRUNC |
        noFollow,
      0o600,
    );
    await handle.writeFile(bytes);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `Could not write attachment to ${outputPath} (${readCauseCode(error)}).`,
    };
  } finally {
    if (handle !== undefined) await handle.close();
  }
}

async function resolveFolderAttachmentPath(
  folderPath: string,
  sourceMessageId: string,
): Promise<
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string }
> {
  if (!sourceMessageId.startsWith(emlPrefix)) {
    return { ok: false, reason: "Invalid eml-folder sourceMessageId." };
  }
  let filename: string;
  try {
    filename = decodeURIComponent(sourceMessageId.slice(emlPrefix.length));
  } catch {
    return {
      ok: false,
      reason: "Invalid encoded eml-folder sourceMessageId.",
    };
  }
  if (
    filename.length === 0 ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0")
  ) {
    return {
      ok: false,
      reason: "Attachment source path escapes configured EML folder.",
    };
  }
  try {
    const folderStat = await lstat(folderPath);
    if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
      return {
        ok: false,
        reason: `EML folder ${folderPath} must be a real directory.`,
      };
    }
  } catch (error) {
    return {
      ok: false,
      reason: `EML folder ${folderPath} is not readable (${readCauseCode(error)}).`,
    };
  }
  let realRoot: string;
  try {
    realRoot = await realpath(folderPath);
  } catch (error) {
    return {
      ok: false,
      reason: `EML folder ${folderPath} could not be resolved (${readCauseCode(error)}).`,
    };
  }
  const resolvedFile = resolve(realRoot, filename);
  if (!resolvedFile.startsWith(`${realRoot}${sep}`)) {
    return {
      ok: false,
      reason: "Attachment source path escapes configured EML folder.",
    };
  }
  return { ok: true, path: resolvedFile };
}

export function buildFolderMailSource(options: {
  readonly provider: FolderProviderConfig;
}): MailSource {
  const folderPath = resolve(options.provider.folderPath);

  async function inspectFolder(): Promise<
    | { readonly ok: true; readonly entries: readonly string[] }
    | { readonly ok: false; readonly reason: string }
  > {
    try {
      const stat = await lstat(folderPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return {
          ok: false,
          reason: `EML folder ${folderPath} must be a real directory.`,
        };
      }
      const names = await readdir(folderPath);
      const emlFiles = names
        .filter((name) => name.toLowerCase().endsWith(".eml"))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return { ok: true, entries: emlFiles };
    } catch (error) {
      const code = readCauseCode(error);
      return {
        ok: false,
        reason: `EML folder ${folderPath} is not readable (${code}).`,
      };
    }
  }

  return {
    async checkHealth({ signal }) {
      if (signal.aborted) {
        return {
          ok: false,
          causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
          reason: "Mail folder health check was aborted.",
        };
      }
      const checked = await inspectFolder();
      if (!checked.ok) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: checked.reason,
        };
      }
      return {
        ok: true,
        providerKind: "eml-folder",
        detail: `EML folder ${folderPath} is readable (${String(checked.entries.length)} .eml files).`,
      };
    },

    async readWindow({ window, signal }) {
      if (signal.aborted) {
        return {
          ok: false,
          causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
          reason: "Mail folder read was aborted.",
        };
      }
      const checked = await inspectFolder();
      if (!checked.ok) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: checked.reason,
        };
      }
      const messages: MailMessage[] = [];
      const failures: {
        readonly sourceMessageId: SourceMessageId;
        readonly reason: string;
        readonly code: string;
      }[] = [];

      for (const filename of checked.entries) {
        const entry = await readFolderEntry({
          folderPath,
          filename,
          effectiveSinceMs: window.effectiveSinceMs.value,
          untilMs: window.untilMs.value,
          signal,
        });
        if (entry.kind === "aborted") {
          return {
            ok: false,
            causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
            reason: entry.reason,
          };
        }
        if (entry.kind === "failure") failures.push(entry.failure);
        if (entry.kind === "message") messages.push(entry.message);
      }
      return { ok: true, messages, failures };
    },

    async downloadAttachment({ target, outputPath, maxBytes, signal }) {
      if (signal.aborted) {
        return {
          ok: false,
          causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
          reason: "Mail folder attachment download was aborted.",
          failureKind: "systemic",
        };
      }
      if (target.sizeBytes > maxBytes.value) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: `Attachment size (${String(target.sizeBytes)} bytes) exceeds maxBytes (${String(maxBytes.value)}).`,
          failureKind: "systemic",
        };
      }
      const resolvedPath = await resolveFolderAttachmentPath(
        folderPath,
        target.sourceMessageId.value,
      );
      if (!resolvedPath.ok) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: resolvedPath.reason,
          failureKind: "systemic",
        };
      }
      const readResult = await readBoundedRegularFile(
        resolvedPath.path,
        maxEmlBytes,
        signal,
      );
      if (!readResult.ok) {
        return {
          ok: false,
          causeCode:
            readResult.code === "ABORTED"
              ? "TRANSIENT_COMPASS_MAIL_UNAVAILABLE"
              : "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: readResult.reason,
          failureKind:
            readResult.code === "ENOENT" ? "per-message-not-found" : "systemic",
        };
      }
      const parsed = readFolderMailMessage({
        sourceMessageId: target.sourceMessageId,
        rawText: readResult.bytes.toString("utf8"),
        fallbackMtimeMs: readResult.mtimeMs,
      });
      const matchedPart = parsed?.partsById.get(target.attachmentId);
      if (matchedPart === undefined) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: `Attachment part ${target.attachmentId} was not found.`,
          failureKind: "per-message-not-found",
        };
      }
      if (matchedPart.decodedBytes.byteLength > maxBytes.value) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: `Decoded attachment size exceeds maxBytes (${String(maxBytes.value)}).`,
          failureKind: "systemic",
        };
      }
      const written = await writeSafeAttachmentFile(
        outputPath,
        matchedPart.decodedBytes,
      );
      if (!written.ok) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: written.reason,
          failureKind: "systemic",
        };
      }
      const fingerprint = readContentFingerprint(matchedPart.decodedBytes);
      if (!fingerprint.ok) {
        return {
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
          reason: fingerprint.reason,
          failureKind: "systemic",
        };
      }
      return {
        ok: true,
        outputPath,
        bytes: matchedPart.decodedBytes.byteLength,
        fingerprint: fingerprint.value,
      };
    },
  };
}
