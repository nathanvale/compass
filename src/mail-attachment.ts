import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ByteLimit,
  EpochMs,
  MailAttachmentKey,
  MailMessageId,
  SourceMessageId,
} from "./mail-config.ts";
import { ContentFingerprint } from "./mail-config.ts";
import type { RuleCheck } from "./rules.ts";

export type MailAttachmentPayload =
  | { readonly kind: "remote"; readonly attachmentId: string }
  | { readonly kind: "inline"; readonly encodedData: string };

export type MailAttachmentTarget = {
  readonly sourceMessageId: SourceMessageId;
  readonly key: MailAttachmentKey;
  readonly payload: MailAttachmentPayload;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
};

export type MailMessage = {
  readonly originKind: "gog" | "eml-folder";
  readonly sourceMessageId: SourceMessageId;
  readonly mailMessageId: MailMessageId | null;
  readonly internalDateMs: EpochMs;
  readonly occurred: string;
  readonly from: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly bodyHtml: string;
  readonly headers: readonly {
    readonly name: string;
    readonly value: string;
  }[];
  readonly labels: readonly string[];
  readonly attachments: readonly MailAttachmentTarget[];
};

export type MailRefusalCode =
  | "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"
  | "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"
  | "TRANSIENT_COMPASS_MAIL_UNAVAILABLE";

export type MailRefusal = {
  readonly ok: false;
  readonly causeCode: MailRefusalCode;
  readonly reason: string;
};

export type MailMessageRefusal = {
  readonly sourceMessageId: SourceMessageId;
  readonly reason: string;
  readonly code: string;
};

export type MailSource = {
  readonly checkHealth: (request: { readonly signal: AbortSignal }) => Promise<
    | {
        readonly ok: true;
        readonly providerKind: "gog" | "eml-folder";
        readonly detail: string;
      }
    | MailRefusal
  >;
  readonly readWindow: (request: {
    readonly window: {
      readonly effectiveSinceMs: EpochMs;
      readonly untilMs: EpochMs;
    };
    readonly signal: AbortSignal;
  }) => Promise<
    | {
        readonly ok: true;
        readonly messages: readonly MailMessage[];
        readonly failures: readonly MailMessageRefusal[];
      }
    | MailRefusal
    | {
        readonly ok: false;
        readonly causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED";
        readonly reason: string;
      }
  >;
  readonly downloadAttachment: (request: {
    readonly target: MailAttachmentTarget;
    readonly outputPath: string;
    readonly maxBytes: ByteLimit;
    readonly signal: AbortSignal;
  }) => Promise<
    | {
        readonly ok: true;
        readonly outputPath: string;
        readonly bytes: number;
        readonly fingerprint: ContentFingerprint;
      }
    | (MailRefusal & {
        readonly failureKind: "per-message-not-found" | "systemic";
      })
  >;
};

export function checkMailAttachment(part: {
  readonly disposition: string | undefined;
  readonly contentId: string | undefined;
  readonly filename: string;
  readonly contentType: string;
  readonly inRelated: boolean;
}): boolean {
  const dispositionType = (part.disposition ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (dispositionType === "attachment") return true;
  if (dispositionType === "inline") return false;
  if (part.contentId !== undefined && part.contentId.trim().length > 0)
    return false;
  if (part.inRelated) return false;
  if (part.filename.trim().length === 0) return false;
  const mimeLower = part.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return !mimeLower.startsWith("image/");
}

function readContentFingerprint(bytes: Buffer): RuleCheck<ContentFingerprint> {
  const hex = createHash("sha256").update(bytes).digest("hex");
  return ContentFingerprint.parse(hex);
}

export function readCauseCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return "UNKNOWN";
  const code: unknown = Object.hasOwn(error, "code")
    ? Reflect.get(error, "code")
    : undefined;
  return typeof code === "string" ? code : "UNKNOWN";
}

const pathFail = (
  reason: string,
): { readonly ok: false; readonly reason: string } => ({ ok: false, reason });

async function checkAttachmentOutputPath(
  outputPath: string,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  const parentDir = dirname(outputPath);
  try {
    const parentStat = await lstat(parentDir);
    if (parentStat.isSymbolicLink())
      return pathFail(
        `Refusing symlink parent directory ${parentDir} (ELOOP).`,
      );
    if (!parentStat.isDirectory())
      return pathFail(
        `Refusing non-directory parent path ${parentDir} (ENOTDIR).`,
      );
  } catch (error) {
    return pathFail(
      `Could not inspect parent directory ${parentDir} (${readCauseCode(error)}).`,
    );
  }
  try {
    const stat = await lstat(outputPath);
    if (stat.isSymbolicLink())
      return pathFail(`Refusing symlink output path ${outputPath} (ELOOP).`);
    if (!stat.isFile())
      return pathFail(
        `Refusing non-regular output path ${outputPath} (EINVAL).`,
      );
    return { ok: true };
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ENOENT") return { ok: true };
    return pathFail(`Could not inspect output path ${outputPath} (${code}).`);
  }
}

type AttachmentDownloadResult =
  | {
      readonly ok: true;
      readonly outputPath: string;
      readonly bytes: number;
      readonly fingerprint: ContentFingerprint;
    }
  | (MailRefusal & {
      readonly failureKind: "per-message-not-found" | "systemic";
    });

const attachmentAbortFail = (): MailRefusal & {
  readonly failureKind: "systemic";
} => ({
  ok: false,
  causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
  reason: "Mail attachment download was aborted.",
  failureKind: "systemic",
});

const attachmentProviderFail = (
  reason: string,
): MailRefusal & { readonly failureKind: "systemic" } => ({
  ok: false,
  causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
  reason,
  failureKind: "systemic",
});

const ignoredDirSyncCodes: ReadonlySet<string> = new Set([
  "EINVAL",
  "EBADF",
  "EISDIR",
]);

async function writeTempAttachmentBytes(
  stagingPath: string,
  bytes: Buffer,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined = undefined;
  try {
    handle = await open(
      stagingPath,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        noFollow,
      0o600,
    );
    await handle.writeFile(bytes);
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `Could not write staged attachment ${stagingPath} (${readCauseCode(error)}).`,
    };
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}

async function publishStagedAttachment(options: {
  readonly stagingPath: string;
  readonly outputPath: string;
  readonly bytes: number;
  readonly fingerprint: ContentFingerprint;
}): Promise<{
  readonly published: boolean;
  readonly result: AttachmentDownloadResult;
}> {
  const parentDir = dirname(options.outputPath);
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let dirHandle: Awaited<ReturnType<typeof open>>;
  try {
    dirHandle = await open(parentDir, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    return {
      published: false,
      result: attachmentProviderFail(
        `Could not open attachment directory ${parentDir} (${readCauseCode(error)}).`,
      ),
    };
  }
  let published = false;
  try {
    await rename(options.stagingPath, options.outputPath);
    published = true;
    try {
      await dirHandle.sync();
    } catch (error) {
      const code = readCauseCode(error);
      if (!ignoredDirSyncCodes.has(code)) {
        return {
          published: true,
          result: attachmentProviderFail(
            `Could not sync attachment directory ${parentDir} (${code}).`,
          ),
        };
      }
    }
    return {
      published: true,
      result: {
        ok: true,
        outputPath: options.outputPath,
        bytes: options.bytes,
        fingerprint: options.fingerprint,
      },
    };
  } catch (error) {
    return {
      published,
      result: attachmentProviderFail(
        `Could not publish downloaded attachment to ${options.outputPath} (${readCauseCode(error)}).`,
      ),
    };
  } finally {
    await dirHandle.close().catch(() => undefined);
  }
}

export async function writeStagedAttachment(options: {
  readonly outputPath: string;
  readonly bytes: Buffer;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}): Promise<AttachmentDownloadResult> {
  if (options.signal.aborted) return attachmentAbortFail();
  if (options.bytes.byteLength > options.maxBytes) {
    return attachmentProviderFail(
      `Decoded attachment size exceeds maxBytes (${String(options.maxBytes)}).`,
    );
  }
  const safeOut = await checkAttachmentOutputPath(options.outputPath);
  if (options.signal.aborted) return attachmentAbortFail();
  if (!safeOut.ok) return attachmentProviderFail(safeOut.reason);

  const fingerprint = readContentFingerprint(options.bytes);
  if (!fingerprint.ok) return attachmentProviderFail(fingerprint.reason);

  const stagingPath = join(
    dirname(options.outputPath),
    `.compass-attachment-${randomUUID()}.tmp`,
  );
  let published = false;
  try {
    const written = await writeTempAttachmentBytes(stagingPath, options.bytes);
    if (!written.ok) return attachmentProviderFail(written.reason);
    if (options.signal.aborted) return attachmentAbortFail();
    const rechecked = await checkAttachmentOutputPath(options.outputPath);
    if (!rechecked.ok) return attachmentProviderFail(rechecked.reason);
    const outcome = await publishStagedAttachment({
      stagingPath,
      outputPath: options.outputPath,
      bytes: options.bytes.byteLength,
      fingerprint: fingerprint.value,
    });
    published = outcome.published;
    return outcome.result;
  } finally {
    if (!published) {
      try {
        await unlink(stagingPath);
      } catch {
        void 0;
      }
    }
  }
}

export async function downloadStagedAttachment(options: {
  readonly outputPath: string;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  readonly fetchToPath: (stagingPath: string) => Promise<
    | { readonly ok: true }
    | (MailRefusal & {
        readonly failureKind: "per-message-not-found" | "systemic";
      })
  >;
}): Promise<AttachmentDownloadResult> {
  if (options.signal.aborted) return attachmentAbortFail();
  const safeOut = await checkAttachmentOutputPath(options.outputPath);
  if (options.signal.aborted) return attachmentAbortFail();
  if (!safeOut.ok) return attachmentProviderFail(safeOut.reason);
  const stagingPath = join(
    dirname(options.outputPath),
    `.compass-attachment-${randomUUID()}.tmp`,
  );
  let published = false;
  try {
    const fetched = await options.fetchToPath(stagingPath);
    if (options.signal.aborted) return attachmentAbortFail();
    if (!fetched.ok) return fetched;
    const verified = await readAttachmentContentFingerprint({
      outputPath: stagingPath,
      maxBytes: options.maxBytes,
      signal: options.signal,
    });
    if (!verified.ok) {
      return verified.kind === "aborted"
        ? {
            ok: false,
            causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
            reason: verified.reason,
            failureKind: "systemic",
          }
        : attachmentProviderFail(verified.reason);
    }
    if (options.signal.aborted) return attachmentAbortFail();
    const rechecked = await checkAttachmentOutputPath(options.outputPath);
    if (options.signal.aborted) return attachmentAbortFail();
    if (!rechecked.ok) return attachmentProviderFail(rechecked.reason);
    const outcome = await publishStagedAttachment({
      stagingPath,
      outputPath: options.outputPath,
      bytes: verified.bytes,
      fingerprint: verified.fingerprint,
    });
    published = outcome.published;
    return outcome.result;
  } finally {
    if (!published) {
      try {
        await unlink(stagingPath);
      } catch {
        void 0;
      }
    }
  }
}

async function readAttachmentContentFingerprint(options: {
  readonly outputPath: string;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}): Promise<
  | {
      readonly ok: true;
      readonly bytes: number;
      readonly fingerprint: ContentFingerprint;
    }
  | {
      readonly ok: false;
      readonly kind: "aborted" | "error";
      readonly reason: string;
    }
> {
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined = undefined;
  try {
    handle = await open(options.outputPath, fsConstants.O_RDONLY | noFollow);
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size > options.maxBytes) {
      return {
        ok: false,
        kind: "error",
        reason:
          "Downloaded attachment failed regular-file or size verification.",
      };
    }
    const chunk = Buffer.alloc(Math.min(64 * 1024, options.maxBytes + 1));
    const hash = createHash("sha256");
    let totalBytes = 0;
    while (true) {
      if (options.signal.aborted) {
        return {
          ok: false,
          kind: "aborted",
          reason: "Mail attachment download was aborted.",
        };
      }
      const toRead = Math.min(chunk.length, options.maxBytes - totalBytes + 1);
      const { bytesRead } = await handle.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > options.maxBytes) {
        return {
          ok: false,
          kind: "error",
          reason:
            "Downloaded attachment exceeded maxBytes during verification.",
        };
      }
      hash.update(chunk.subarray(0, bytesRead));
    }
    const fingerprint = ContentFingerprint.parse(hash.digest("hex"));
    if (!fingerprint.ok) {
      return { ok: false, kind: "error", reason: fingerprint.reason };
    }
    await handle.chmod(0o600);
    await handle.sync();
    return { ok: true, bytes: totalBytes, fingerprint: fingerprint.value };
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      reason: `Could not verify downloaded attachment on disk (${readCauseCode(error)}).`,
    };
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}
