import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { readCauseCode } from "./mail-attachment.ts";
import type { ByteLimit } from "./mail-config.ts";
import { ContentFingerprint } from "./mail-config.ts";
import type { RuleCheck } from "./rules.ts";

export const maxCaptureBytes = 50 * 1024 * 1024;

const chunkSizeBytes = 64 * 1024;
const textOverlapChars = 256;
const controlCharacterPattern = /\p{Cc}/u;
const wordCharPattern = /\w/;
const noFollowFlag =
  typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const nonBlockFlag =
  typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;

const harLogPattern = /"log"\s*:/i;
const harDetailPattern = /"(?:entries|cookies)"\s*:/i;
const htmlDocPattern = /<!doctype\s+html\b|<html\b/i;
const mimeVersionPattern = /\bmime-version\s*:/i;
const contentLocationPattern = /\bcontent-location\s*:/i;
const secretTextPattern =
  /\bcookie\s*:|\basp\.net_sessionid\s*=|\bcf_clearance\s*=|\baccesstoken\s*=/i;

const printToPdfRepair =
  "Save the document from your browser as a PDF (or use Print-to-PDF with headers/footers disabled) and pass that .pdf path to compass capture add.";

const refusedArchiveExtensions = new Set([
  ".html",
  ".htm",
  ".mhtml",
  ".mht",
  ".webarchive",
]);

const docxContentType =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const formatSpecs = [
  {
    kind: "binary",
    extension: ".pdf",
    contentType: "application/pdf",
    magicBytes: [0x25, 0x50, 0x44, 0x46, 0x2d],
  },
  {
    kind: "binary",
    extension: ".docx",
    contentType: docxContentType,
    magicBytes: [0x50, 0x4b, 0x03, 0x04],
  },
  {
    kind: "binary",
    extension: ".png",
    contentType: "image/png",
    magicBytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  },
  {
    kind: "binary",
    extension: ".jpg",
    contentType: "image/jpeg",
    magicBytes: [0xff, 0xd8, 0xff],
  },
  {
    kind: "binary",
    extension: ".jpeg",
    contentType: "image/jpeg",
    magicBytes: [0xff, 0xd8, 0xff],
  },
  { kind: "text", extension: ".txt", contentType: "text/plain" },
  { kind: "text", extension: ".md", contentType: "text/markdown" },
] as const;

type CaptureFormatSpec = (typeof formatSpecs)[number];
type CaptureExtension = CaptureFormatSpec["extension"];
type CaptureContentType = CaptureFormatSpec["contentType"];

export type CapturePayload = {
  readonly path: string;
  readonly extension: CaptureExtension;
  readonly contentType: CaptureContentType;
  readonly sizeBytes: number;
  readonly fingerprint: ContentFingerprint;
};

const allowedFormatMap = new Map<string, CaptureFormatSpec>(
  formatSpecs.map((spec) => [spec.extension, spec]),
);

export const captureContentTypes: ReadonlySet<string> = new Set(
  formatSpecs.map((spec) => spec.contentType),
);

type OpenHandle = Awaited<ReturnType<typeof open>>;

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

function resolveCaptureFormat(
  resolvedPath: string,
): RuleCheck<CaptureFormatSpec> {
  const ext = extname(resolvedPath).toLowerCase();
  if (ext === ".har") {
    return fail(
      `Refusing .har capture payload (${resolvedPath}) because HAR archives contain live session cookies. Repair: ${printToPdfRepair}`,
    );
  }
  if (refusedArchiveExtensions.has(ext)) {
    return fail(
      `Refusing ${ext} capture payload (${resolvedPath}) because browser page archives can leak Portal session query parameters or omit embedded assets. Repair: ${printToPdfRepair}`,
    );
  }
  const spec = allowedFormatMap.get(ext);
  if (spec === undefined) {
    const shownExt = ext.length > 0 ? ext : "(no extension)";
    return fail(
      `Refusing unsupported capture extension ${shownExt} (${resolvedPath}). Allowed extensions: .pdf, .docx, .png, .jpg, .jpeg, .txt, .md. Repair: ${printToPdfRepair}`,
    );
  }
  return succeed(spec);
}

function matchesMagicPrefix(
  headerBytes: readonly number[],
  expected: readonly number[],
): boolean {
  if (headerBytes.length < expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (headerBytes[index] !== expected[index]) return false;
  }
  return true;
}

type TextScreenState = {
  overlap: string;
  prevEndedWithWordChar: boolean;
  sawHarLog: boolean;
  sawHarDetail: boolean;
  sawMimeVersion: boolean;
  sawContentLocation: boolean;
};

function screenTextWindow(
  state: TextScreenState,
  decodedChunk: string,
  extension: ".txt" | ".md",
): RuleCheck<true> {
  const prefix = state.prevEndedWithWordChar ? "a" : "";
  const combined = `${prefix}${state.overlap}${decodedChunk}`;
  if (htmlDocPattern.test(combined)) {
    return fail(
      `Refusing ${extension} capture payload containing HTML markup. Repair: ${printToPdfRepair}`,
    );
  }
  if (secretTextPattern.test(combined)) {
    return fail(
      `Refusing ${extension} capture payload containing raw cookie or session query secrets. Repair: ${printToPdfRepair}`,
    );
  }
  if (harLogPattern.test(combined)) state.sawHarLog = true;
  if (harDetailPattern.test(combined)) state.sawHarDetail = true;
  if (state.sawHarLog && state.sawHarDetail) {
    return fail(
      `Refusing ${extension} capture payload containing HAR JSON session data. Repair: ${printToPdfRepair}`,
    );
  }
  if (mimeVersionPattern.test(combined)) state.sawMimeVersion = true;
  if (contentLocationPattern.test(combined)) state.sawContentLocation = true;
  if (state.sawMimeVersion && state.sawContentLocation) {
    return fail(
      `Refusing ${extension} capture payload containing MHTML archive headers. Repair: ${printToPdfRepair}`,
    );
  }
  if (combined.length <= textOverlapChars) {
    state.overlap = combined;
    state.prevEndedWithWordChar = false;
  } else {
    const sliceStart = combined.length - textOverlapChars;
    const precedingChar = combined[sliceStart - 1] ?? "";
    state.prevEndedWithWordChar = wordCharPattern.test(precedingChar);
    state.overlap = combined.slice(sliceStart);
  }
  return succeed(true);
}

type StreamVerifyState = {
  readonly headerBytes: number[];
  magicChecked: boolean;
  readonly decoder: TextDecoder | null;
  readonly textState: TextScreenState;
};

function verifyBinaryChunk(
  state: StreamVerifyState,
  slice: Buffer,
  spec: Extract<CaptureFormatSpec, { readonly kind: "binary" }>,
  resolvedPath: string,
): RuleCheck<true> {
  if (state.magicChecked) return succeed(true);
  const needed = spec.magicBytes.length - state.headerBytes.length;
  const take = Math.min(needed, slice.length);
  for (let index = 0; index < take; index += 1) {
    const value = slice[index];
    if (value !== undefined) state.headerBytes.push(value);
  }
  if (state.headerBytes.length < spec.magicBytes.length) return succeed(true);
  if (!matchesMagicPrefix(state.headerBytes, spec.magicBytes)) {
    return fail(
      `Capture payload ${resolvedPath} does not match expected ${spec.extension} magic bytes. Repair: ${printToPdfRepair}`,
    );
  }
  state.magicChecked = true;
  return succeed(true);
}

function verifyTextChunk(
  state: StreamVerifyState,
  slice: Buffer,
  spec: Extract<CaptureFormatSpec, { readonly kind: "text" }>,
  resolvedPath: string,
): RuleCheck<true> {
  if (slice.includes(0)) {
    return fail(
      `Capture payload ${resolvedPath} contains NUL bytes and is not plain ${spec.extension} text. Repair: Re-save the file as UTF-8 text without binary NUL bytes.`,
    );
  }
  if (state.decoder === null) return succeed(true);
  let decoded: string;
  try {
    decoded = state.decoder.decode(slice, { stream: true });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return fail(
      `Capture payload ${resolvedPath} is not valid UTF-8 text. Repair: Re-save the file as valid UTF-8 text.`,
    );
  }
  return screenTextWindow(state.textState, decoded, spec.extension);
}

function finalizeStreamVerification(
  state: StreamVerifyState,
  totalBytes: number,
  spec: CaptureFormatSpec,
  resolvedPath: string,
): RuleCheck<true> {
  if (totalBytes === 0) {
    return fail(`Capture payload ${resolvedPath} is empty (0 bytes).`);
  }
  if (spec.kind === "binary") {
    return state.magicChecked
      ? succeed(true)
      : fail(
          `Capture payload ${resolvedPath} is too short to match expected ${spec.extension} magic bytes. Repair: ${printToPdfRepair}`,
        );
  }
  if (state.decoder === null) return succeed(true);
  let tail: string;
  try {
    tail = state.decoder.decode();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return fail(
      `Capture payload ${resolvedPath} ends with an incomplete UTF-8 sequence. Repair: Re-save the file as valid UTF-8 text without truncated bytes.`,
    );
  }
  return tail.length > 0
    ? screenTextWindow(state.textState, tail, spec.extension)
    : succeed(true);
}

function createStreamVerifyState(spec: CaptureFormatSpec): StreamVerifyState {
  return {
    headerBytes: [],
    magicChecked: false,
    decoder:
      spec.kind === "text" ? new TextDecoder("utf-8", { fatal: true }) : null,
    textState: {
      overlap: "",
      prevEndedWithWordChar: false,
      sawHarLog: false,
      sawHarDetail: false,
      sawMimeVersion: false,
      sawContentLocation: false,
    },
  };
}

function verifyStreamChunk(
  state: StreamVerifyState,
  slice: Buffer,
  spec: CaptureFormatSpec,
  resolvedPath: string,
): RuleCheck<true> {
  return spec.kind === "binary"
    ? verifyBinaryChunk(state, slice, spec, resolvedPath)
    : verifyTextChunk(state, slice, spec, resolvedPath);
}

async function streamAndVerifyPayload(options: {
  readonly handle: OpenHandle;
  readonly resolvedPath: string;
  readonly spec: CaptureFormatSpec;
  readonly maxBytes: number;
  readonly signal: AbortSignal | undefined;
}): Promise<
  RuleCheck<{
    readonly sizeBytes: number;
    readonly fingerprint: ContentFingerprint;
  }>
> {
  const buffer = Buffer.alloc(Math.min(chunkSizeBytes, options.maxBytes + 1));
  const hash = createHash("sha256");
  const state = createStreamVerifyState(options.spec);
  let totalBytes = 0;

  while (true) {
    if (options.signal?.aborted) {
      return fail("Capture payload read was cancelled before completion.");
    }
    const toRead = Math.min(buffer.length, options.maxBytes - totalBytes + 1);
    const { bytesRead } = await options.handle.read(buffer, 0, toRead, null);
    if (options.signal?.aborted) {
      return fail("Capture payload read was cancelled before completion.");
    }
    if (bytesRead === 0) break;

    totalBytes += bytesRead;
    if (totalBytes > options.maxBytes) {
      return fail(
        `Capture payload ${options.resolvedPath} exceeds maximum size of ${String(options.maxBytes)} bytes.`,
      );
    }

    const slice = buffer.subarray(0, bytesRead);
    hash.update(slice);
    const chunkCheck = verifyStreamChunk(
      state,
      slice,
      options.spec,
      options.resolvedPath,
    );
    if (!chunkCheck.ok) return chunkCheck;
  }

  const finalCheck = finalizeStreamVerification(
    state,
    totalBytes,
    options.spec,
    options.resolvedPath,
  );
  if (!finalCheck.ok) return finalCheck;

  const fingerprint = ContentFingerprint.parse(hash.digest("hex"));
  if (!fingerprint.ok) return fingerprint;
  return succeed({ sizeBytes: totalBytes, fingerprint: fingerprint.value });
}

async function inspectCapturePath(
  resolvedPath: string,
): Promise<RuleCheck<true>> {
  try {
    const stat = await lstat(resolvedPath);
    if (stat.isSymbolicLink()) {
      return fail(
        `Capture payload ${resolvedPath} must be a regular document, not a symlink.`,
      );
    }
    if (!stat.isFile()) {
      return fail(
        `Capture payload ${resolvedPath} must be a regular document, not a directory or special path.`,
      );
    }
    return succeed(true);
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ENOENT") {
      return fail(`Capture payload ${resolvedPath} does not exist.`);
    }
    return fail(`Could not inspect capture payload ${resolvedPath} (${code}).`);
  }
}

async function openAndVerifyCaptureHandle(options: {
  readonly resolvedPath: string;
  readonly spec: CaptureFormatSpec;
  readonly maxBytes: number;
  readonly signal: AbortSignal | undefined;
}): Promise<RuleCheck<CapturePayload>> {
  let handle: OpenHandle | null = null;
  try {
    handle = await open(
      options.resolvedPath,
      fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag,
    );
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return fail(
        `Capture payload ${options.resolvedPath} is not a regular document.`,
      );
    }
    if (fdStat.size === 0) {
      return fail(
        `Capture payload ${options.resolvedPath} is empty (0 bytes).`,
      );
    }
    if (fdStat.size > options.maxBytes) {
      return fail(
        `Capture payload ${options.resolvedPath} exceeds maximum size of ${String(options.maxBytes)} bytes (${String(fdStat.size)} bytes).`,
      );
    }
    const verified = await streamAndVerifyPayload({
      handle,
      resolvedPath: options.resolvedPath,
      spec: options.spec,
      maxBytes: options.maxBytes,
      signal: options.signal,
    });
    if (!verified.ok) return verified;
    if (verified.value.sizeBytes !== fdStat.size) {
      const verb =
        verified.value.sizeBytes < fdStat.size
          ? "was truncated during read"
          : "changed size during read";
      return fail(
        `Capture payload ${options.resolvedPath} ${verb}. Repair: wait for the browser download to finish and retry.`,
      );
    }
    return succeed({
      path: options.resolvedPath,
      extension: options.spec.extension,
      contentType: options.spec.contentType,
      sizeBytes: verified.value.sizeBytes,
      fingerprint: verified.value.fingerprint,
    });
  } catch (error) {
    const code = readCauseCode(error);
    if (code === "ELOOP") {
      return fail(
        `Capture payload ${options.resolvedPath} must be a regular document, not a symlink.`,
      );
    }
    return fail(
      `Could not read capture payload ${options.resolvedPath} (${code}).`,
    );
  } finally {
    if (handle !== null) {
      await handle.close().catch((_error: unknown) => undefined);
    }
  }
}

export async function readCapturePayload(options: {
  readonly path: string;
  readonly maxBytes?: ByteLimit;
  readonly signal?: AbortSignal;
}): Promise<RuleCheck<CapturePayload>> {
  const rawPath = options.path;
  if (rawPath.trim().length === 0 || controlCharacterPattern.test(rawPath)) {
    return fail("Capture payload path must be a non-empty valid path.");
  }
  const resolvedPath = resolve(rawPath);
  const formatCheck = resolveCaptureFormat(resolvedPath);
  if (!formatCheck.ok) return formatCheck;

  if (options.signal?.aborted) {
    return fail("Capture payload read was cancelled before completion.");
  }
  const inspected = await inspectCapturePath(resolvedPath);
  if (!inspected.ok) return inspected;

  return openAndVerifyCaptureHandle({
    resolvedPath,
    spec: formatCheck.value,
    maxBytes: options.maxBytes?.value ?? maxCaptureBytes,
    signal: options.signal,
  });
}
