import type { MailAttachmentTarget, MailMessage } from "./mail-attachment.ts";
import { checkMailAttachment } from "./mail-attachment.ts";
import type { SourceMessageId } from "./mail-config.ts";
import { EpochMs, MailMessageId } from "./mail-config.ts";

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

type TextDecoderLabel = NonNullable<
  ConstructorParameters<typeof TextDecoder>[0]
>;

const charsetLabelMap: ReadonlyMap<string, TextDecoderLabel> = new Map<
  string,
  TextDecoderLabel
>([
  ["utf-8", "utf-8"],
  ["utf8", "utf-8"],
  ["unicode-1-1-utf-8", "utf-8"],
  ["us-ascii", "utf-8"],
  ["ascii", "utf-8"],
  ["iso-8859-1", "iso-8859-1"],
  ["iso8859-1", "iso-8859-1"],
  ["iso_8859-1", "iso-8859-1"],
  ["latin1", "iso-8859-1"],
  ["l1", "iso-8859-1"],
  ["windows-1252", "windows-1252"],
  ["cp1252", "windows-1252"],
  ["x-cp1252", "windows-1252"],
  ["windows-1250", "windows-1250"],
  ["cp1250", "windows-1250"],
  ["windows-1251", "windows-1251"],
  ["cp1251", "windows-1251"],
  ["windows-1253", "windows-1253"],
  ["windows-1254", "windows-1254"],
  ["windows-1255", "windows-1255"],
  ["windows-1256", "windows-1256"],
  ["windows-1257", "windows-1257"],
  ["windows-1258", "windows-1258"],
  ["iso-8859-2", "iso-8859-2"],
  ["iso-8859-3", "iso-8859-3"],
  ["iso-8859-4", "iso-8859-4"],
  ["iso-8859-5", "iso-8859-5"],
  ["iso-8859-6", "iso-8859-6"],
  ["iso-8859-7", "iso-8859-7"],
  ["iso-8859-8", "iso-8859-8"],
  ["iso-8859-10", "iso-8859-10"],
  ["iso-8859-13", "iso-8859-13"],
  ["iso-8859-14", "iso-8859-14"],
  ["iso-8859-15", "iso-8859-15"],
  ["iso-8859-16", "iso-8859-16"],
  ["utf-16le", "utf-16le"],
  ["utf-16be", "utf-16be"],
  ["koi8-r", "koi8-r"],
  ["koi8-u", "koi8-u"],
  ["macintosh", "macintosh"],
  ["shift_jis", "shift_jis"],
  ["euc-jp", "euc-jp"],
  ["iso-2022-jp", "iso-2022-jp"],
  ["gbk", "gbk"],
  ["gb18030", "gb18030"],
  ["big5", "big5"],
  ["euc-kr", "euc-kr"],
]);

function resolveCharsetLabel(
  charset: string | undefined,
): TextDecoderLabel | undefined {
  if (charset === undefined) return undefined;
  const normalized = charset
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  return charsetLabelMap.get(normalized);
}

function decodeBytesWithCharset(
  bytes: Buffer,
  charset: string | undefined,
): string {
  const label = resolveCharsetLabel(charset);
  if (label !== undefined) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function decodeHexEscapedBytes(
  input: string,
  underscoreAsSpace: boolean,
): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (underscoreAsSpace && ch === "_") {
      bytes.push(0x20);
      continue;
    }
    if (ch === "=" && i + 2 < input.length) {
      const hex = input.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(input.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

function decodeSingleEncodedWord(
  fullMatch: string,
  rawCharset: string,
  encoding: string,
  payload: string,
): string {
  const label = resolveCharsetLabel(rawCharset.split("*")[0]);
  if (label === undefined) return fullMatch;
  let bytes: Buffer;
  if (encoding.toUpperCase() === "B") {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return fullMatch;
    bytes = Buffer.from(payload, "base64");
  } else {
    bytes = decodeHexEscapedBytes(payload, true);
  }
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return fullMatch;
  }
}

export function readMailSubject(raw: string): string {
  if (!raw.includes("=?")) return raw;
  const collapsed = raw.replace(
    /(=\?[^\s?]+\?[bBqQ]\?[^\s?]*\?=)[ \t\r\n]+(?==\?[^\s?]+\?[bBqQ]\?[^\s?]*\?=)/g,
    "$1",
  );
  return collapsed.replace(
    /=\?([^\s?]+)\?([bBqQ])\?([^\s?]*)\?=/g,
    (fullMatch: string, charset: string, encoding: string, payload: string) =>
      decodeSingleEncodedWord(fullMatch, charset, encoding, payload),
  );
}

function splitHeaderAndBody(rawLatin1: string): {
  readonly headerBlock: string;
  readonly bodyLatin1: string;
} {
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

function decodeTransferBody(
  bodyLatin1: string,
  encoding: string | undefined,
): Buffer {
  const lower = (encoding ?? "7bit").trim().toLowerCase();
  if (lower === "base64")
    return Buffer.from(bodyLatin1.replace(/\s+/g, ""), "base64");
  if (lower === "quoted-printable")
    return decodeHexEscapedBytes(bodyLatin1.replace(/=\r?\n/g, ""), false);
  return Buffer.from(bodyLatin1, "latin1");
}

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function splitMultipartBody(
  bodyLatin1: string,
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
  for (const match of bodyLatin1.matchAll(pattern)) {
    const matchIndex = match.index;
    if (partStart !== null) {
      parts.push(bodyLatin1.slice(partStart, matchIndex).replace(/\r?\n$/, ""));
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
  readonly headers: readonly MailHeaderEntry[];
  readonly contentTypeRaw: string;
  readonly mimeType: string;
  readonly bodyLatin1: string;
  readonly partId: string;
  readonly inRelated: boolean;
  readonly textChunks: string[];
  readonly htmlChunks: string[];
  readonly leafParts: ParsedEmlPart[];
}): void {
  const disposition = readMailHeader(options.headers, "Content-Disposition");
  const contentId = readMailHeader(options.headers, "Content-ID");
  const filename =
    extractHeaderParam(disposition, "filename") ??
    extractHeaderParam(options.contentTypeRaw, "name") ??
    "";
  const decodedBytes = decodeTransferBody(
    options.bodyLatin1,
    readMailHeader(options.headers, "Content-Transfer-Encoding"),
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
  const charset = extractHeaderParam(options.contentTypeRaw, "charset");
  if (options.mimeType === "text/plain")
    options.textChunks.push(decodeBytesWithCharset(decodedBytes, charset));
  else if (options.mimeType === "text/html")
    options.htmlChunks.push(decodeBytesWithCharset(decodedBytes, charset));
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
  const boundary = extractHeaderParam(contentTypeRaw, "boundary");

  if (mimeType.startsWith("multipart/") && boundary && boundary.length > 0) {
    return parseMultipartChildren(
      options,
      bodyLatin1,
      boundary,
      options.inRelated || mimeType === "multipart/related",
    );
  }
  collectEmlLeafPart({
    headers,
    contentTypeRaw,
    mimeType: mimeType.startsWith("multipart/") ? "text/plain" : mimeType,
    bodyLatin1,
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
