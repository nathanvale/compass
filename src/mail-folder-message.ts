import type { MailAttachmentTarget, MailMessage } from "./mail-attachment.ts";
import { checkMailAttachment } from "./mail-attachment.ts";
import type { SourceMessageId } from "./mail-config.ts";
import { EpochMs, MailMessageId } from "./mail-config.ts";
import {
  readMailBodyBytes,
  readMailSubject,
  readMailTextPart,
} from "./mail-text.ts";

export type MailHeaderEntry = { readonly name: string; readonly value: string };

const maxMimeDepth = 32;

type ParsedEmlPart = {
  readonly partId: string;
  readonly contentType: string;
  readonly filename: string;
  readonly decodedBytes: Buffer;
};

export const readMailHeader = (
  headers: readonly MailHeaderEntry[],
  name: string,
): string | undefined => {
  const lower = name.toLowerCase();
  return headers.find((header) => header.name.toLowerCase() === lower)?.value;
};

export { readMailSubject, readMailTextPart };

function splitHeaderAndBody(rawLatin1: string): {
  readonly headerBlock: string;
  readonly bodyLatin1: string;
} {
  if (rawLatin1.startsWith("\r\n")) {
    return { headerBlock: "", bodyLatin1: rawLatin1.slice(2) };
  }
  if (rawLatin1.startsWith("\n")) {
    return { headerBlock: "", bodyLatin1: rawLatin1.slice(1) };
  }
  const crlfSplit = rawLatin1.indexOf("\r\n\r\n");
  const lfSplit = rawLatin1.indexOf("\n\n");
  if (crlfSplit !== -1 && (lfSplit === -1 || crlfSplit < lfSplit))
    return {
      headerBlock: rawLatin1.slice(0, crlfSplit),
      bodyLatin1: rawLatin1.slice(crlfSplit + 4),
    };
  if (lfSplit !== -1)
    return {
      headerBlock: rawLatin1.slice(0, lfSplit),
      bodyLatin1: rawLatin1.slice(lfSplit + 2),
    };
  return { headerBlock: rawLatin1, bodyLatin1: "" };
}

function parseRfc5322Headers(
  headerBlockLatin1: string,
): readonly MailHeaderEntry[] {
  const headerUtf8 = Buffer.from(headerBlockLatin1, "latin1").toString("utf8");
  const rawLines = headerUtf8.replace(/\r\n/g, "\n").split("\n");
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
  const headers: MailHeaderEntry[] = [];
  for (const line of unfolded) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    if (name.length > 0)
      headers.push({ name, value: line.slice(colon + 1).trim() });
  }
  return headers;
}

function readQuotedParamValue(
  headerValue: string,
  startIndex: number,
): { readonly value: string; readonly nextIndex: number } | null {
  let value = "";
  let index = startIndex + 1;
  while (index < headerValue.length) {
    const ch = headerValue[index];
    if (ch === "\\" && index + 1 < headerValue.length) {
      value += headerValue[index + 1] ?? "";
      index += 2;
      continue;
    }
    if (ch === '"') {
      index += 1;
      while (index < headerValue.length && headerValue[index] !== ";") {
        index += 1;
      }
      return { value, nextIndex: index };
    }
    value += ch ?? "";
    index += 1;
  }
  return null;
}

function skipToNextSemicolon(headerValue: string, startIndex: number): number {
  let index = startIndex;
  let inQuotes = false;
  while (index < headerValue.length) {
    const ch = headerValue[index];
    if (inQuotes) {
      if (ch === "\\" && index + 1 < headerValue.length) {
        index += 2;
        continue;
      }
      if (ch === '"') inQuotes = false;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ";") {
      return index + 1;
    }
    index += 1;
  }
  return index;
}

function skipParamChars(
  headerValue: string,
  startIndex: number,
  skipSemicolon: boolean,
): number {
  let index = startIndex;
  while (index < headerValue.length) {
    const ch = headerValue[index];
    if (ch !== " " && ch !== "\t" && (!skipSemicolon || ch !== ";")) break;
    index += 1;
  }
  return index;
}

function readParamValue(
  headerValue: string,
  startIndex: number,
): { readonly value: string; readonly nextIndex: number } | null {
  const index = skipParamChars(headerValue, startIndex, false);
  if (headerValue[index] === '"') {
    return readQuotedParamValue(headerValue, index);
  }
  let end = index;
  while (end < headerValue.length && headerValue[end] !== ";") {
    end += 1;
  }
  return { value: headerValue.slice(index, end).trim(), nextIndex: end };
}

function extractHeaderParam(
  headerValue: string | undefined,
  paramName: string,
): string | undefined {
  if (headerValue === undefined) return undefined;
  const target = paramName.toLowerCase();
  let index = skipToNextSemicolon(headerValue, 0);
  while (index < headerValue.length) {
    index = skipParamChars(headerValue, index, true);
    const nameStart = index;
    while (
      index < headerValue.length &&
      headerValue[index] !== "=" &&
      headerValue[index] !== ";"
    ) {
      index += 1;
    }
    const name = headerValue.slice(nameStart, index).trim().toLowerCase();
    if (headerValue[index] !== "=") {
      index += 1;
      continue;
    }
    const parsed = readParamValue(headerValue, index + 1);
    if (parsed === null) return undefined;
    if (name === target) return parsed.value;
    index = parsed.nextIndex;
  }
  return undefined;
}

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function stripBoundaryEol(segment: string, boundaryEol: "\r\n" | "\n"): string {
  if (boundaryEol === "\r\n" && segment.endsWith("\r\n")) {
    return segment.slice(0, -2);
  }
  if (segment.endsWith("\n")) return segment.slice(0, -1);
  return segment;
}

function splitMultipartBody(
  bodyLatin1: string,
  boundary: string,
): readonly string[] | null {
  if (boundary.length === 0) return null;
  const pattern = new RegExp(
    `--${escapeRegExp(boundary)}(--)?[ \\t]*(\\r\\n|\\n|$)`,
    "g",
  );
  const parts: string[] = [];
  let partStart: number | null = null;
  let boundaryEol: "\r\n" | "\n" = "\r\n";
  let closed = false;
  for (const match of bodyLatin1.matchAll(pattern)) {
    const matchIndex = match.index;
    if (matchIndex > 0 && bodyLatin1[matchIndex - 1] !== "\n") continue;
    if (partStart !== null) {
      parts.push(
        stripBoundaryEol(bodyLatin1.slice(partStart, matchIndex), boundaryEol),
      );
    }
    if (match[1] === "--") {
      closed = true;
      break;
    }
    boundaryEol = match[2] === "\n" ? "\n" : "\r\n";
    partStart = matchIndex + match[0].length;
  }
  if (!closed || parts.length === 0) return null;
  return parts;
}

function collectEmlLeafPart(options: {
  readonly headers: readonly MailHeaderEntry[];
  readonly contentTypeRaw: string;
  readonly mimeType: string;
  readonly bodyLatin1: string;
  readonly partId: string;
  readonly inRelated: boolean;
  readonly textChunks: string[];
  readonly htmlChunks: string[];
  readonly leafParts: ParsedEmlPart[];
}): boolean {
  const disposition = readMailHeader(options.headers, "Content-Disposition");
  const contentId = readMailHeader(options.headers, "Content-ID");
  const filename =
    extractHeaderParam(disposition, "filename") ??
    extractHeaderParam(options.contentTypeRaw, "name") ??
    "";
  const decodedBytes = readMailBodyBytes(
    options.bodyLatin1,
    readMailHeader(options.headers, "Content-Transfer-Encoding"),
  );
  if (decodedBytes === null) return false;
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
    return true;
  }
  if (options.mimeType === "text/plain")
    options.textChunks.push(
      readMailTextPart(decodedBytes, options.contentTypeRaw),
    );
  else if (options.mimeType === "text/html")
    options.htmlChunks.push(
      readMailTextPart(decodedBytes, options.contentTypeRaw),
    );
  return true;
}

type MimeWalkOptions = {
  readonly rawPartLatin1: string;
  readonly partId: string;
  readonly inRelated: boolean;
  readonly depth: number;
  readonly textChunks: string[];
  readonly htmlChunks: string[];
  readonly leafParts: ParsedEmlPart[];
};

function parseMultipartChildren(
  options: MimeWalkOptions,
  bodyLatin1: string,
  boundary: string,
  childInRelated: boolean,
): boolean {
  const children = splitMultipartBody(bodyLatin1, boundary);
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
      rawPartLatin1: child,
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
  const { headerBlock, bodyLatin1 } = splitHeaderAndBody(options.rawPartLatin1);
  const headers = parseRfc5322Headers(headerBlock);
  const contentTypeRaw =
    readMailHeader(headers, "Content-Type") ?? "text/plain; charset=utf-8";
  const mimeType =
    contentTypeRaw.split(";")[0]?.trim().toLowerCase() || "text/plain";
  if (mimeType.startsWith("multipart/")) {
    const boundary = extractHeaderParam(contentTypeRaw, "boundary");
    if (boundary === undefined || boundary.length === 0) return false;
    return parseMultipartChildren(
      options,
      bodyLatin1,
      boundary,
      options.inRelated || mimeType === "multipart/related",
    );
  }
  return collectEmlLeafPart({
    headers,
    contentTypeRaw,
    mimeType,
    bodyLatin1,
    partId: options.partId,
    inRelated: options.inRelated,
    textChunks: options.textChunks,
    htmlChunks: options.htmlChunks,
    leafParts: options.leafParts,
  });
}

export function readFolderMailMessage(options: {
  readonly sourceMessageId: SourceMessageId;
  readonly rawBytes: Buffer;
}): {
  readonly message: MailMessage;
  readonly partsById: ReadonlyMap<string, ParsedEmlPart>;
} | null {
  const rawLatin1 = options.rawBytes.toString("latin1");
  const { headerBlock } = splitHeaderAndBody(rawLatin1);
  const headers = parseRfc5322Headers(headerBlock);
  const dateHeader = readMailHeader(headers, "Date");
  const parsedDate =
    dateHeader === undefined ? Number.NaN : Date.parse(dateHeader);
  if (!Number.isFinite(parsedDate)) return null;
  const internalDate = EpochMs.parse(Math.floor(parsedDate));
  if (!internalDate.ok) return null;

  const mailMessageId = MailMessageId.parse(
    readMailHeader(headers, "Message-ID") ?? "",
  );
  const textChunks: string[] = [];
  const htmlChunks: string[] = [];
  const leafParts: ParsedEmlPart[] = [];
  if (
    !parseMimeTree({
      rawPartLatin1: rawLatin1,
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
      payload: { kind: "remote", attachmentId: part.partId },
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
      from: readMailHeader(headers, "From") ?? "",
      subject: readMailSubject(readMailHeader(headers, "Subject") ?? ""),
      bodyText: textChunks.join("\n"),
      bodyHtml: htmlChunks.join("\n"),
      headers,
      labels: [],
      attachments,
    },
    partsById,
  };
}
