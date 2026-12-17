import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type {
  MailAttachmentPayload,
  MailMessage,
  MailRefusal,
  MailSource,
} from "./attachment.ts";
import { readCauseCode } from "../portal/rules.ts";
import { writeStagedAttachment } from "./attachment.ts";
import type { MailConfig } from "./rules.ts";
import { SourceMessageId } from "./rules.ts";
import { readMailDataBytes, readMailDataSize } from "./text.ts";
import { readFolderMailMessage } from "./folder-message.ts";

const maxEmlBytes = 50 * 1024 * 1024;
const emlPrefix = "eml:";

const folderAborted = (reason: string): MailRefusal => ({
  ok: false,
  causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
  reason,
});

const folderUnavailable = (reason: string): MailRefusal => ({
  ok: false,
  causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
  reason,
});

const folderDownloadFail = (
  failure: MailRefusal,
  failureKind: "per-message-not-found" | "systemic" = "systemic",
): MailRefusal & {
  readonly failureKind: "per-message-not-found" | "systemic";
} => ({ ...failure, failureKind });

type FolderProviderConfig = Extract<
  MailConfig["provider"],
  { readonly kind: "eml-folder" }
>;

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<
  | { readonly ok: true; readonly bytes: Buffer }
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
      reason: `Could not inspect ${filePath} (${code}). Repair: verify that the .eml file exists and is accessible.`,
    };
  }
  if (signal.aborted) {
    return { ok: false, code: "ABORTED", reason: "Operation was aborted." };
  }
  if (statResult.isSymbolicLink() || !statResult.isFile()) {
    return {
      ok: false,
      code: "ELOOP",
      reason: `Refusing non-regular or symlink entry ${filePath}. Repair: replace the entry with a regular .eml file.`,
    };
  }
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined = undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
    if (signal.aborted) {
      return { ok: false, code: "ABORTED", reason: "Operation was aborted." };
    }
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return {
        ok: false,
        code: "EINVAL",
        reason: `${filePath} is not a regular file. Repair: replace the entry with a regular .eml file.`,
      };
    }
    if (fdStat.size > maxBytes) {
      return {
        ok: false,
        code: "EFBIG",
        reason: `${filePath} exceeds ${String(maxBytes)} bytes. Repair: archive or remove the oversized .eml file.`,
      };
    }
    if (signal.aborted) {
      return { ok: false, code: "ABORTED", reason: "Operation was aborted." };
    }
    const bytes = await handle.readFile();
    if (signal.aborted) {
      return { ok: false, code: "ABORTED", reason: "Operation was aborted." };
    }
    return { ok: true, bytes };
  } catch (error) {
    const code = readCauseCode(error);
    return {
      ok: false,
      code,
      reason: `Could not read ${filePath} (${code}). Repair: check file permissions and retry.`,
    };
  } finally {
    if (handle !== undefined)
      await handle.close().catch((_error: unknown) => undefined);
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
    rawBytes: readResult.bytes,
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

async function resolveFolderAttachmentPath(
  folderPath: string,
  sourceMessageId: string,
): Promise<
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string }
> {
  if (!sourceMessageId.startsWith(emlPrefix)) {
    return {
      ok: false,
      reason:
        "Invalid eml-folder sourceMessageId. Repair: pass a sourceMessageId returned by readWindow.",
    };
  }
  let filename: string;
  try {
    filename = decodeURIComponent(sourceMessageId.slice(emlPrefix.length));
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return {
      ok: false,
      reason:
        "Invalid encoded eml-folder sourceMessageId. Repair: pass a valid percent-encoded sourceMessageId.",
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
      reason:
        "Attachment source path escapes configured EML folder. Repair: use a filename within the configured EML folder.",
    };
  }
  try {
    const folderStat = await lstat(folderPath);
    if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
      return {
        ok: false,
        reason: `EML folder ${folderPath} must be a real directory. Repair: configure a real directory path for folderPath.`,
      };
    }
  } catch (error) {
    return {
      ok: false,
      reason: `EML folder ${folderPath} is not readable (${readCauseCode(error)}). Repair: check folder path and permissions.`,
    };
  }
  let realRoot: string;
  try {
    realRoot = await realpath(folderPath);
  } catch (error) {
    return {
      ok: false,
      reason: `EML folder ${folderPath} could not be resolved (${readCauseCode(error)}). Repair: check folder path and permissions.`,
    };
  }
  const resolvedFile = resolve(realRoot, filename);
  if (!resolvedFile.startsWith(`${realRoot}${sep}`)) {
    return {
      ok: false,
      reason:
        "Attachment source path escapes configured EML folder. Repair: use a filename within the configured EML folder.",
    };
  }
  return { ok: true, path: resolvedFile };
}

async function downloadRemoteFolderAttachment(options: {
  readonly folderPath: string;
  readonly sourceMessageId: SourceMessageId;
  readonly attachmentId: string;
  readonly outputPath: string;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}) {
  const abortMsg = "Mail folder attachment download was aborted.";
  const resolvedPath = await resolveFolderAttachmentPath(
    options.folderPath,
    options.sourceMessageId.value,
  );
  if (options.signal.aborted)
    return folderDownloadFail(folderAborted(abortMsg));
  if (!resolvedPath.ok)
    return folderDownloadFail(folderUnavailable(resolvedPath.reason));
  const readResult = await readBoundedRegularFile(
    resolvedPath.path,
    maxEmlBytes,
    options.signal,
  );
  if (!readResult.ok)
    return folderDownloadFail(
      readResult.code === "ABORTED"
        ? folderAborted(readResult.reason)
        : folderUnavailable(readResult.reason),
      readResult.code === "ENOENT" ? "per-message-not-found" : "systemic",
    );
  const parsed = readFolderMailMessage({
    sourceMessageId: options.sourceMessageId,
    rawBytes: readResult.bytes,
  });
  if (parsed === null)
    return folderDownloadFail(
      folderUnavailable(
        `Could not parse EML message ${options.sourceMessageId.value}. Repair: inspect the raw .eml file for malformed headers or MIME structure.`,
      ),
    );
  const matchedPart = parsed.partsById.get(options.attachmentId);
  if (matchedPart === undefined)
    return folderDownloadFail(
      folderUnavailable(
        `Attachment part ${options.attachmentId} was not found. Repair: refresh the message listing and retry.`,
      ),
      "per-message-not-found",
    );
  return await writeStagedAttachment({
    outputPath: options.outputPath,
    bytes: matchedPart.decodedBytes,
    maxBytes: options.maxBytes,
    signal: options.signal,
  });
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
      if (signal.aborted)
        return folderAborted("Mail folder health check was aborted.");
      const checked = await inspectFolder();
      if (signal.aborted)
        return folderAborted("Mail folder health check was aborted.");
      if (!checked.ok) return folderUnavailable(checked.reason);
      return {
        ok: true,
        providerKind: "eml-folder",
        detail: `EML folder ${folderPath} is readable (${String(checked.entries.length)} .eml files).`,
      };
    },

    async readWindow({ window, signal }) {
      if (signal.aborted) return folderAborted("Mail folder read was aborted.");
      const checked = await inspectFolder();
      if (signal.aborted) return folderAborted("Mail folder read was aborted.");
      if (!checked.ok) return folderUnavailable(checked.reason);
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
        if (entry.kind === "aborted") return folderAborted(entry.reason);
        if (entry.kind === "failure") failures.push(entry.failure);
        if (entry.kind === "message") messages.push(entry.message);
      }
      return { ok: true, messages, failures };
    },

    async downloadAttachment({ target, outputPath, maxBytes, signal }) {
      const abortMsg = "Mail folder attachment download was aborted.";
      if (signal.aborted) return folderDownloadFail(folderAborted(abortMsg));
      const payload: MailAttachmentPayload = target.payload;
      switch (payload.kind) {
        case "inline": {
          const decodedLength = readMailDataSize(payload.encodedData);
          if (decodedLength === null)
            return folderDownloadFail(
              folderUnavailable(
                "Inline attachment data is empty or malformed base64url. Repair: inspect the source message attachment payload.",
              ),
            );
          if (decodedLength > maxBytes.value)
            return folderDownloadFail(
              folderUnavailable(
                `Attachment size (${String(decodedLength)} bytes) exceeds maxBytes (${String(maxBytes.value)}). Repair: raise maxBytes or skip this attachment.`,
              ),
            );
          const bytes = readMailDataBytes(payload.encodedData);
          if (bytes === null)
            return folderDownloadFail(
              folderUnavailable(
                "Inline attachment data is empty or malformed base64url. Repair: inspect the source message attachment payload.",
              ),
            );
          return await writeStagedAttachment({
            outputPath,
            bytes,
            maxBytes: maxBytes.value,
            signal,
          });
        }
        case "remote": {
          if (target.sizeBytes > maxBytes.value)
            return folderDownloadFail(
              folderUnavailable(
                `Attachment size (${String(target.sizeBytes)} bytes) exceeds maxBytes (${String(maxBytes.value)}). Repair: raise maxBytes or skip this attachment.`,
              ),
            );
          return await downloadRemoteFolderAttachment({
            folderPath,
            sourceMessageId: target.sourceMessageId,
            attachmentId: payload.attachmentId,
            outputPath,
            maxBytes: maxBytes.value,
            signal,
          });
        }
        default: {
          const unhandled: never = payload;
          return unhandled;
        }
      }
    },
  };
}
