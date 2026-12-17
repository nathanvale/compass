import type { MailAttachmentTarget, MailMessage } from "./mail-attachment.ts";
import { checkMailAttachment } from "./mail-attachment.ts";
import type { SourceMessageId } from "./mail-config.ts";
import { EpochMs, MailMessageId } from "./mail-config.ts";
import { readRuleRecord } from "./rules.ts";

type HeaderEntry = { readonly name: string; readonly value: string };

const maxMimeDepth = 32;

type ParsedEmlPart = {
  readonly partId: string;
  readonly contentType: string;
  readonly filename: string;
  readonly decodedBytes: Buffer;
};

function readHeadersList(raw: unknown): readonly HeaderEntry[] {
  if (!Array.isArray(raw)) return [];
  const headers: HeaderEntry[] = [];
  for (const item of raw) {
    const name = readRuleRecord(item, "name");
    const value = readRuleRecord(item, "value");
    if (typeof name === "string" && typeof value === "string")
      headers.push({ name, value });
  }
  return headers;
}

const findHeader = (
  headers: readonly HeaderEntry[],
  name: string,
): string | undefined => {
  const lower = name.toLowerCase();
  return headers.find((header) => header.name.toLowerCase() === lower)?.value;
};

const readStringField = (record: unknown, key: string): string => {
  const value = readRuleRecord(record, key);
  return typeof value === "string" ? value : "";
};

const readSafeSize = (record: unknown): number => {
  const size = readRuleRecord(record, "size");
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0
    ? size
    : 0;
};

function collectGogPartAttachment(options: {
  readonly part: unknown;
  readonly body: unknown;
  readonly headers: readonly HeaderEntry[];
  readonly mimeType: string;
  readonly sourceMessageId: SourceMessageId;
  readonly inRelated: boolean;
  readonly attachments: MailAttachmentTarget[];
}): boolean {
  const attachmentId = readStringField(options.body, "attachmentId");
  if (attachmentId.length === 0 || attachmentId.startsWith("-")) return false;
  const filename = readStringField(options.part, "filename");
  const partId = readStringField(options.part, "partId");
  if (
    checkMailAttachment({
      disposition: findHeader(options.headers, "Content-Disposition"),
      contentId: findHeader(options.headers, "Content-ID"),
      filename,
      contentType: options.mimeType,
      inRelated: options.inRelated,
    })
  ) {
    options.attachments.push({
      sourceMessageId: options.sourceMessageId,
      key: { kind: "mime", partId: partId || attachmentId },
      attachmentId,
      filename: filename || partId || attachmentId,
      contentType: options.mimeType || "application/octet-stream",
      sizeBytes: readSafeSize(options.body),
    });
  }
  return true;
}

function walkGogParts(options: {
  readonly part: unknown;
  readonly sourceMessageId: SourceMessageId;
  readonly inRelated: boolean;
  readonly depth: number;
  readonly textChunks: string[];
  readonly htmlChunks: string[];
  readonly attachments: MailAttachmentTarget[];
}): boolean {
  if (options.depth > maxMimeDepth) return false;
  const mimeType = readStringField(options.part, "mimeType");
  const mimeLower = mimeType.toLowerCase();
  const headers = readHeadersList(readRuleRecord(options.part, "headers"));
  const body = readRuleRecord(options.part, "body");
  const wasAttachment = collectGogPartAttachment({
    part: options.part,
    body,
    headers,
    mimeType,
    sourceMessageId: options.sourceMessageId,
    inRelated: options.inRelated,
    attachments: options.attachments,
  });
  if (!wasAttachment) {
    const rawData = readStringField(body, "data");
    if (
      rawData.length > 0 &&
      (mimeLower === "text/plain" || mimeLower === "text/html")
    ) {
      const decoded = Buffer.from(rawData, "base64url").toString("utf8");
      if (mimeLower === "text/plain") options.textChunks.push(decoded);
      else options.htmlChunks.push(decoded);
    }
  }
  const children = readRuleRecord(options.part, "parts");
  if (!Array.isArray(children)) return true;
  const childInRelated =
    options.inRelated || mimeLower.startsWith("multipart/related");
  for (const child of children) {
    const childOk = walkGogParts({
      ...options,
      part: child,
      inRelated: childInRelated,
      depth: options.depth + 1,
    });
    if (!childOk) return false;
  }
  return true;
}

const readStringArray = (raw: unknown): readonly string[] =>
  Array.isArray(raw)
    ? raw.flatMap((e) => (typeof e === "string" ? [e] : []))
    : [];

export function readProgramMailMessage(
  sourceMessageId: SourceMessageId,
  stdout: string,
):
  | { readonly ok: true; readonly message: MailMessage }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: "gog gmail get returned invalid JSON." };
  }
  const messageObj = readRuleRecord(parsed, "message");
  const internalDate = EpochMs.parse(
    readRuleRecord(messageObj, "internalDate"),
  );
  if (!internalDate.ok) {
    return {
      ok: false,
      reason: `gog gmail get missing valid internalDate: ${internalDate.reason}`,
    };
  }
  const payload = readRuleRecord(messageObj, "payload");
  const headers = readHeadersList(readRuleRecord(payload, "headers"));
  const topHeaders = readRuleRecord(parsed, "headers");
  const parsedMessageId = MailMessageId.parse(
    findHeader(headers, "Message-ID") ??
      readStringField(topHeaders, "message_id"),
  );
  const textChunks: string[] = [];
  const htmlChunks: string[] = [];
  const attachments: MailAttachmentTarget[] = [];
  if (
    payload !== undefined &&
    !walkGogParts({
      part: payload,
      sourceMessageId,
      inRelated: false,
      depth: 0,
      textChunks,
      htmlChunks,
      attachments,
    })
  )
    return { ok: false, reason: "gog gmail get MIME nesting exceeded depth." };
  const fallbackBody = readStringField(parsed, "body");
  return {
    ok: true,
    message: {
      originKind: "gog",
      sourceMessageId,
      mailMessageId: parsedMessageId.ok ? parsedMessageId.value : null,
      internalDateMs: internalDate.value,
      occurred: new Date(internalDate.value.value).toISOString(),
      from: findHeader(headers, "From") ?? readStringField(topHeaders, "from"),
      subject:
        findHeader(headers, "Subject") ??
        readStringField(topHeaders, "subject"),
      bodyText: textChunks.length > 0 ? textChunks.join("\n") : fallbackBody,
      bodyHtml: htmlChunks.join("\n"),
      headers,
      labels: readStringArray(readRuleRecord(messageObj, "labelIds")),
      attachments,
    },
  };
}

function splitHeaderAndBody(raw: string): {
  readonly headerBlock: string;
  readonly bodyText: string;
} {
  const crlfSplit = raw.indexOf("\r\n\r\n");
  const lfSplit = raw.indexOf("\n\n");
  if (crlfSplit !== -1 && (lfSplit === -1 || crlfSplit < lfSplit))
    return {
      headerBlock: raw.slice(0, crlfSplit),
      bodyText: raw.slice(crlfSplit + 4),
    };
  if (lfSplit !== -1)
    return {
      headerBlock: raw.slice(0, lfSplit),
      bodyText: raw.slice(lfSplit + 2),
    };
  return { headerBlock: raw, bodyText: "" };
}

function parseRfc5322Headers(headerBlock: string): readonly HeaderEntry[] {
  const rawLines = headerBlock.replace(/\r\n/g, "\n").split("\n");
  const unfolded: string[] = [];
  for (const line of rawLines) {
    if (
      (line.startsWith(" ") || line.startsWith("\t")) &&
      unfolded.length > 0
    ) {
      unfolded.push(`${unfolded.pop() ?? ""} ${line.trim()}`);
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }
  const headers: HeaderEntry[] = [];
  for (const line of unfolded) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    if (name.length > 0)
      headers.push({ name, value: line.slice(colon + 1).trim() });
  }
  return headers;
}

function extractHeaderParam(
  headerValue: string | undefined,
  paramName: string,
): string | undefined {
  if (headerValue === undefined) return undefined;
  const pattern = new RegExp(
    `(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`,
    "i",
  );
  const match = pattern.exec(headerValue);
  return match?.[1] ?? match?.[2];
}

function decodeQuotedPrintable(input: string): Buffer {
  const normalized = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === "=" && i + 2 < normalized.length) {
      const hex = normalized.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(normalized.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

function decodeTransferBody(
  body: string,
  encoding: string | undefined,
): Buffer {
  const lower = (encoding ?? "7bit").trim().toLowerCase();
  if (lower === "base64")
    return Buffer.from(body.replace(/\s+/g, ""), "base64");
  if (lower === "quoted-printable") return decodeQuotedPrintable(body);
  return Buffer.from(body, "utf8");
}

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function splitMultipartBody(
  body: string,
  boundary: string,
): readonly string[] | null {
  if (boundary.length === 0) return null;
  const pattern = new RegExp(
    `^--${escapeRegExp(boundary)}(--)?[ \\t]*\\r?(?:\\n|$)`,
    "gm",
  );
  const parts: string[] = [];
  let partStart: number | null = null;
  let closed = false;
  for (const match of body.matchAll(pattern)) {
    const matchIndex = match.index;
    if (partStart !== null) {
      parts.push(body.slice(partStart, matchIndex).replace(/\r?\n$/, ""));
    }
    if (match[1] === "--") {
      closed = true;
      break;
    }
    partStart = matchIndex + match[0].length;
  }
  if (!closed || parts.length === 0) return null;
  return parts;
}

function collectEmlLeafPart(options: {
  readonly headers: readonly HeaderEntry[];
  readonly contentTypeRaw: string;
  readonly mimeType: string;
  readonly bodyText: string;
  readonly partId: string;
  readonly inRelated: boolean;
  readonly textChunks: string[];
  readonly htmlChunks: string[];
  readonly leafParts: ParsedEmlPart[];
}): void {
  const disposition = findHeader(options.headers, "Content-Disposition");
  const contentId = findHeader(options.headers, "Content-ID");
  const filename =
    extractHeaderParam(disposition, "filename") ??
    extractHeaderParam(options.contentTypeRaw, "name") ??
    "";
  const decodedBytes = decodeTransferBody(
    options.bodyText,
    findHeader(options.headers, "Content-Transfer-Encoding"),
  );
  if (
    checkMailAttachment({
      disposition,
      contentId,
      filename,
      contentType: options.mimeType,
      inRelated: options.inRelated,
    })
  ) {
    options.leafParts.push({
      partId: options.partId || "0",
      contentType: options.mimeType,
      filename: filename || `part-${options.partId || "0"}`,
      decodedBytes,
    });
    return;
  }
  if (options.mimeType === "text/plain")
    options.textChunks.push(decodedBytes.toString("utf8"));
  else if (options.mimeType === "text/html")
    options.htmlChunks.push(decodedBytes.toString("utf8"));
}

type MimeWalkOptions = {
  readonly rawPart: string;
  readonly partId: string;
  readonly inRelated: boolean;
  readonly depth: number;
  readonly textChunks: string[];
  readonly htmlChunks: string[];
  readonly leafParts: ParsedEmlPart[];
};

function parseMultipartChildren(
  options: MimeWalkOptions,
  bodyText: string,
  boundary: string,
  childInRelated: boolean,
): boolean {
  const children = splitMultipartBody(bodyText, boundary);
  if (children === null) return false;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child === undefined) continue;
    const childId =
      options.partId.length === 0
        ? String(i)
        : `${options.partId}.${String(i)}`;
    const childOk = parseMimeTree({
      ...options,
      rawPart: child,
      partId: childId,
      inRelated: childInRelated,
      depth: options.depth + 1,
    });
    if (!childOk) return false;
  }
  return true;
}

function parseMimeTree(options: MimeWalkOptions): boolean {
  if (options.depth > maxMimeDepth) return false;
  const { headerBlock, bodyText } = splitHeaderAndBody(options.rawPart);
  const headers = parseRfc5322Headers(headerBlock);
  const contentTypeRaw =
    findHeader(headers, "Content-Type") ?? "text/plain; charset=utf-8";
  const mimeType =
    contentTypeRaw.split(";")[0]?.trim().toLowerCase() || "text/plain";
  const boundary = extractHeaderParam(contentTypeRaw, "boundary");

  if (mimeType.startsWith("multipart/") && boundary && boundary.length > 0) {
    return parseMultipartChildren(
      options,
      bodyText,
      boundary,
      options.inRelated || mimeType === "multipart/related",
    );
  }
  collectEmlLeafPart({
    headers,
    contentTypeRaw,
    mimeType: mimeType.startsWith("multipart/") ? "text/plain" : mimeType,
    bodyText,
    partId: options.partId,
    inRelated: options.inRelated,
    textChunks: options.textChunks,
    htmlChunks: options.htmlChunks,
    leafParts: options.leafParts,
  });
  return true;
}

export function readFolderMailMessage(options: {
  readonly sourceMessageId: SourceMessageId;
  readonly rawText: string;
}): {
  readonly message: MailMessage;
  readonly partsById: ReadonlyMap<string, ParsedEmlPart>;
} | null {
  const { headerBlock } = splitHeaderAndBody(options.rawText);
  const headers = parseRfc5322Headers(headerBlock);
  const dateHeader = findHeader(headers, "Date");
  const parsedDate =
    dateHeader === undefined ? Number.NaN : Date.parse(dateHeader);
  if (!Number.isFinite(parsedDate)) return null;
  const internalDate = EpochMs.parse(Math.floor(parsedDate));
  if (!internalDate.ok) return null;

  const mailMessageId = MailMessageId.parse(
    findHeader(headers, "Message-ID") ?? "",
  );
  const textChunks: string[] = [];
  const htmlChunks: string[] = [];
  const leafParts: ParsedEmlPart[] = [];
  if (
    !parseMimeTree({
      rawPart: options.rawText,
      partId: "",
      inRelated: false,
      depth: 0,
      textChunks,
      htmlChunks,
      leafParts,
    })
  )
    return null;

  const partsById = new Map<string, ParsedEmlPart>();
  const attachments: MailAttachmentTarget[] = [];
  for (const part of leafParts) {
    partsById.set(part.partId, part);
    attachments.push({
      sourceMessageId: options.sourceMessageId,
      key: { kind: "mime", partId: part.partId },
      attachmentId: part.partId,
      filename: part.filename,
      contentType: part.contentType,
      sizeBytes: part.decodedBytes.byteLength,
    });
  }

  return {
    message: {
      originKind: "eml-folder",
      sourceMessageId: options.sourceMessageId,
      mailMessageId: mailMessageId.ok ? mailMessageId.value : null,
      internalDateMs: internalDate.value,
      occurred: new Date(internalDate.value.value).toISOString(),
      from: findHeader(headers, "From") ?? "",
      subject: findHeader(headers, "Subject") ?? "",
      bodyText: textChunks.join("\n"),
      bodyHtml: htmlChunks.join("\n"),
      headers,
      labels: [],
      attachments,
    },
    partsById,
  };
}
