import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  buildAttachmentFolder,
  checkAttachmentPath,
} from "./attachment-path.ts";
import { checkPortalState } from "./portal-adapter.ts";
import type {
  AttachmentId,
  DownloadPath,
  PortalOrigin,
  RedactedSession,
} from "./rules.ts";
import { redactedSessionText } from "./rules.ts";
import type { PortalRequest } from "./session-adapter.ts";

const defaultMaxAttachmentBytes = 50 * 1024 * 1024;
const defaultAttachmentTimeoutMilliseconds = 30_000;

export type AttachmentDownloadOutcome =
  | {
      readonly kind: "downloaded";
      readonly locator: `compass:v1:attachment:${number}`;
      readonly attachmentId: number;
      readonly outputPath: string;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: "already-present";
      readonly locator: `compass:v1:attachment:${number}`;
      readonly attachmentId: number;
      readonly outputPath: string;
    }
  | { readonly kind: "path-refused"; readonly reason: string }
  | { readonly kind: "challenged" }
  | { readonly kind: "expired" }
  | { readonly kind: "unavailable"; readonly reason: string };

type AttachmentDownloadRequest = {
  readonly origin: PortalOrigin;
  readonly session: RedactedSession;
  readonly attachmentId: AttachmentId;
  readonly downloadPath: DownloadPath;
  readonly outputFolder: string;
  readonly name?: string;
  readonly signal: AbortSignal;
  readonly commitWrite?: (
    commit: () => void,
    outputPath: string,
  ) => Promise<boolean>;
};

export type AttachmentAdapter = {
  readonly download: (
    request: AttachmentDownloadRequest,
  ) => Promise<AttachmentDownloadOutcome>;
};

type AttachmentAdapterSetup = {
  readonly fetchFn: PortalRequest;
  readonly timeoutMilliseconds?: number;
  readonly maxAttachmentBytes?: number;
};

type StreamWriteOutcome =
  | { readonly ok: true; readonly sizeBytes: number }
  | { readonly ok: false; readonly reason: string };

type CommitOutcome =
  | { readonly kind: "downloaded" }
  | { readonly kind: "already-present" }
  | { readonly kind: "path-refused"; readonly reason: string };

type AtomicWriteOutcome =
  | { readonly kind: "downloaded"; readonly sizeBytes: number }
  | { readonly kind: "already-present" }
  | { readonly kind: "path-refused"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

function errorCode(error: unknown): string | undefined {
  if (
    typeof error !== "object" ||
    error === null ||
    !Object.hasOwn(error, "code")
  ) {
    return undefined;
  }
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function abortReason(
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal,
  error?: unknown,
): string {
  if (timeoutSignal.aborted || isTimeoutError(error))
    return "Attachment download timed out.";
  if (callerSignal.aborted)
    return "Attachment download was cancelled before completion.";
  return "Portal could not be reached.";
}

function writeAllSync(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.byteLength) {
    offset += writeSync(fd, chunk, offset, chunk.byteLength - offset);
  }
}

function fsyncFolder(folderPath: string): void {
  let dirFd: number | null = null;
  try {
    dirFd = openSync(folderPath, constants.O_RDONLY);
    fsyncSync(dirFd);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "EINVAL" && code !== "EBADF" && code !== "EPERM") throw error;
  } finally {
    closeFdQuietly(dirFd);
  }
}

function removeTempPath(tempPath: string): void {
  try {
    unlinkSync(tempPath);
  } catch (error) {
    void error;
  }
}

async function cancelUnreadBody(response: Response): Promise<void> {
  await response.body?.cancel().catch((_error: unknown) => undefined);
}

function inspectExistingTarget(outputPath: string): CommitOutcome {
  try {
    const stat = lstatSync(outputPath, { throwIfNoEntry: false });
    if (stat !== undefined && stat.isSymbolicLink()) {
      return {
        kind: "path-refused",
        reason: "Target attachment path must not be a symlink.",
      };
    }
    if (stat !== undefined && stat.isFile()) {
      return { kind: "already-present" };
    }
    return {
      kind: "path-refused",
      reason: "Target attachment path is not a regular file.",
    };
  } catch (error) {
    const code = errorCode(error);
    return {
      kind: "path-refused",
      reason:
        code === undefined
          ? `Could not inspect attachment path ${outputPath}.`
          : `Could not inspect attachment path ${outputPath} (${code}).`,
    };
  }
}

function commitTempToTarget(
  tempPath: string,
  outputPath: string,
  outputFolder: string,
): CommitOutcome {
  try {
    linkSync(tempPath, outputPath);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return inspectExistingTarget(outputPath);
    }
    throw error;
  }
  unlinkSync(tempPath);
  fsyncFolder(outputFolder);
  return { kind: "downloaded" };
}

async function streamBodyToFd(input: {
  readonly response: Response;
  readonly fd: number;
  readonly maxBytes: number;
  readonly combinedSignal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal;
}): Promise<StreamWriteOutcome> {
  if (input.response.body === null) return { ok: true, sizeBytes: 0 };
  const reader = input.response.body.getReader();
  let totalBytes = 0;
  let finished = false;
  const onAbort = (): void => {
    void reader.cancel().catch((_error: unknown) => undefined);
  };
  input.combinedSignal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (input.combinedSignal.aborted)
        return {
          ok: false,
          reason: abortReason(input.timeoutSignal, input.callerSignal),
        };
      const step = await reader.read();
      if (input.combinedSignal.aborted)
        return {
          ok: false,
          reason: abortReason(input.timeoutSignal, input.callerSignal),
        };
      if (step.done) {
        finished = true;
        return { ok: true, sizeBytes: totalBytes };
      }
      const chunk: unknown = step.value;
      if (!(chunk instanceof Uint8Array)) {
        finished = true;
        await reader.cancel().catch((_error: unknown) => undefined);
        return {
          ok: false,
          reason: "Portal returned a non-binary attachment stream.",
        };
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > input.maxBytes) {
        finished = true;
        await reader.cancel().catch((_error: unknown) => undefined);
        return {
          ok: false,
          reason: "Attachment exceeded the 50 MiB download limit.",
        };
      }
      writeAllSync(input.fd, chunk);
    }
  } finally {
    input.combinedSignal.removeEventListener("abort", onAbort);
    if (!finished) await reader.cancel().catch((_error: unknown) => undefined);
    reader.releaseLock();
  }
}

function closeFdQuietly(fd: number | null): void {
  if (fd === null) return;
  try {
    closeSync(fd);
  } catch (error) {
    void error;
  }
}

async function commitAttachmentWrite(input: {
  readonly tempPath: string;
  readonly outputPath: string;
  readonly outputFolder: string;
  readonly sizeBytes: number;
  readonly commitWrite?: AttachmentDownloadRequest["commitWrite"];
}): Promise<AtomicWriteOutcome> {
  let commitResult: CommitOutcome = { kind: "downloaded" };
  const commit = (): void => {
    commitResult = commitTempToTarget(
      input.tempPath,
      input.outputPath,
      input.outputFolder,
    );
  };
  if (input.commitWrite === undefined) {
    commit();
    return commitResult.kind === "downloaded"
      ? { kind: "downloaded", sizeBytes: input.sizeBytes }
      : commitResult;
  }
  const confirmed = await input.commitWrite(commit, input.outputPath);
  if (commitResult.kind !== "downloaded") return commitResult;
  if (!confirmed) {
    return {
      kind: "unavailable",
      reason: "Attachment write could not be confirmed on disk.",
    };
  }
  return { kind: "downloaded", sizeBytes: input.sizeBytes };
}

async function writeAtomicAttachment(input: {
  readonly response: Response;
  readonly attachmentId: AttachmentId;
  readonly outputFolder: string;
  readonly outputPath: string;
  readonly maxBytes: number;
  readonly combinedSignal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal;
  readonly commitWrite?: AttachmentDownloadRequest["commitWrite"];
}): Promise<AtomicWriteOutcome> {
  const folderReady = buildAttachmentFolder(input.outputFolder);
  if (!folderReady.ok) {
    await cancelUnreadBody(input.response);
    return { kind: "unavailable", reason: folderReady.reason };
  }
  const tempPath = join(
    input.outputFolder,
    `.compass-tmp-${String(input.attachmentId.value)}-${randomUUID()}`,
  );
  let fd: number | null = null;
  let streamStarted = false;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    streamStarted = true;
    const streamed = await streamBodyToFd({
      response: input.response,
      fd,
      maxBytes: input.maxBytes,
      combinedSignal: input.combinedSignal,
      timeoutSignal: input.timeoutSignal,
      callerSignal: input.callerSignal,
    });
    if (!streamed.ok) {
      return { kind: "unavailable", reason: streamed.reason };
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    return await commitAttachmentWrite({
      tempPath,
      outputPath: input.outputPath,
      outputFolder: input.outputFolder,
      sizeBytes: streamed.sizeBytes,
      ...(input.commitWrite === undefined
        ? {}
        : { commitWrite: input.commitWrite }),
    });
  } catch (error) {
    if (!streamStarted) await cancelUnreadBody(input.response);
    const reason =
      input.timeoutSignal.aborted ||
      input.callerSignal.aborted ||
      isAbortError(error) ||
      isTimeoutError(error)
        ? abortReason(input.timeoutSignal, input.callerSignal, error)
        : "Could not write Attachment to disk.";
    return { kind: "unavailable", reason };
  } finally {
    closeFdQuietly(fd);
    removeTempPath(tempPath);
  }
}

function exceedsContentLength(response: Response, maxBytes: number): boolean {
  const rawLength = response.headers.get("content-length");
  return (
    rawLength !== null &&
    /^[0-9]+$/.test(rawLength) &&
    Number(rawLength) > maxBytes
  );
}

export function attachmentAdapter(
  setup: AttachmentAdapterSetup,
): AttachmentAdapter {
  const timeoutMilliseconds =
    setup.timeoutMilliseconds ?? defaultAttachmentTimeoutMilliseconds;
  const maxBytes = setup.maxAttachmentBytes ?? defaultMaxAttachmentBytes;

  return {
    async download(request): Promise<AttachmentDownloadOutcome> {
      const locator: `compass:v1:attachment:${number}` = `compass:v1:attachment:${request.attachmentId.value}`;
      if (
        redactedSessionText(request.downloadPath.value, request.session) !==
        request.downloadPath.value
      ) {
        return {
          kind: "path-refused",
          reason: "Download path contained a session secret.",
        };
      }
      const pathCheck = checkAttachmentPath(
        request.outputFolder,
        request.attachmentId,
        request.downloadPath,
        request.name,
      );
      if (pathCheck.kind === "path-refused") {
        return {
          kind: "path-refused",
          reason: redactedSessionText(pathCheck.reason, request.session),
        };
      }
      if (pathCheck.kind === "already-present") {
        return {
          kind: "already-present",
          locator,
          attachmentId: request.attachmentId.value,
          outputPath: pathCheck.outputPath,
        };
      }
      const timeoutController = new AbortController();
      const timer = setTimeout(() => {
        timeoutController.abort(new Error("Attachment download timed out."));
      }, timeoutMilliseconds);
      const combinedSignal = AbortSignal.any([
        request.signal,
        timeoutController.signal,
      ]);

      try {
        const response = await setup.fetchFn(
          `${request.origin.value}${request.downloadPath.value}`,
          {
            method: "GET",
            headers: { Cookie: request.session.reveal() },
            redirect: "manual",
            signal: combinedSignal,
          },
        );
        const checked = await checkPortalState(response, request.session);
        if (!checked.ok) return checked.outcome;
        if (exceedsContentLength(response, maxBytes)) {
          await response.body?.cancel().catch((_error: unknown) => undefined);
          return {
            kind: "unavailable",
            reason: "Attachment exceeded the 50 MiB download limit.",
          };
        }
        const written = await writeAtomicAttachment({
          response,
          attachmentId: request.attachmentId,
          outputFolder: pathCheck.outputFolder,
          outputPath: pathCheck.outputPath,
          maxBytes,
          combinedSignal,
          timeoutSignal: timeoutController.signal,
          callerSignal: request.signal,
          commitWrite: request.commitWrite,
        });
        if (written.kind === "already-present") {
          return {
            kind: "already-present",
            locator,
            attachmentId: request.attachmentId.value,
            outputPath: pathCheck.outputPath,
          };
        }
        if (written.kind === "path-refused") {
          return {
            kind: "path-refused",
            reason: redactedSessionText(written.reason, request.session),
          };
        }
        if (written.kind === "unavailable") {
          return {
            kind: "unavailable",
            reason: redactedSessionText(written.reason, request.session),
          };
        }
        return {
          kind: "downloaded",
          locator,
          attachmentId: request.attachmentId.value,
          outputPath: pathCheck.outputPath,
          sizeBytes: written.sizeBytes,
        };
      } catch (error) {
        return {
          kind: "unavailable",
          reason: redactedSessionText(
            abortReason(timeoutController.signal, request.signal, error),
            request.session,
          ),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
