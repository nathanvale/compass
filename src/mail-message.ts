import type { MailAttachmentTarget, MailMessage } from "./mail-attachment.ts";
import { checkMailAttachment } from "./mail-attachment.ts";
import type { SourceMessageId } from "./mail-config.ts";
import { EpochMs, MailMessageId } from "./mail-config.ts";
import type { MailHeaderEntry } from "./mail-folder-message.ts";
import { readMailHeader, readMailSubject } from "./mail-folder-message.ts";
import { readRuleRecord } from "./rules.ts";

const maxMimeDepth = 32;

function readHeadersList(raw: unknown): readonly MailHeaderEntry[] {
  if (!Array.isArray(raw)) return [];
  const headers: MailHeaderEntry[] = [];
  for (const item of raw) {
    const name = readRuleRecord(item, "name");
    const value = readRuleRecord(item, "value");
    if (typeof name === "string" && typeof value === "string")
      headers.push({ name, value });
  }
  return headers;
}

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
  readonly headers: readonly MailHeaderEntry[];
  readonly mimeType: string;
  readonly sourceMessageId: SourceMessageId;
  readonly inRelated: boolean;
  readonly attachments: MailAttachmentTarget[];
}): boolean {
  const filename = readStringField(options.part, "filename");
  const partId = readStringField(options.part, "partId");
  const isAttachment = checkMailAttachment({
    disposition: readMailHeader(options.headers, "Content-Disposition"),
    contentId: readMailHeader(options.headers, "Content-ID"),
    filename,
    contentType: options.mimeType,
    inRelated: options.inRelated,
  });
  const attachmentId = readStringField(options.body, "attachmentId");
  if (attachmentId.length > 0 && !attachmentId.startsWith("-")) {
    if (isAttachment) {
      options.attachments.push({
        sourceMessageId: options.sourceMessageId,
        key: { kind: "mime", partId: partId || attachmentId },
        payload: { kind: "remote", attachmentId },
        filename: filename || partId || attachmentId,
        contentType: options.mimeType || "application/octet-stream",
        sizeBytes: readSafeSize(options.body),
      });
    }
    return true;
  }
  const bodyData = readStringField(options.body, "data");
  if (bodyData.length > 0 && isAttachment) {
    const reportedSize = readSafeSize(options.body);
    const sizeBytes =
      reportedSize > 0
        ? reportedSize
        : Buffer.from(bodyData, "base64url").byteLength;
    options.attachments.push({
      sourceMessageId: options.sourceMessageId,
      key: { kind: "mime", partId: partId || filename || "inline" },
      payload: { kind: "inline", encodedData: bodyData },
      filename: filename || partId || "attachment",
      contentType: options.mimeType || "application/octet-stream",
      sizeBytes,
    });
    return true;
  }
  return false;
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
    readMailHeader(headers, "Message-ID") ??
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
  const rawSubject =
    readMailHeader(headers, "Subject") ??
    readStringField(topHeaders, "subject");
  return {
    ok: true,
    message: {
      originKind: "gog",
      sourceMessageId,
      mailMessageId: parsedMessageId.ok ? parsedMessageId.value : null,
      internalDateMs: internalDate.value,
      occurred: new Date(internalDate.value.value).toISOString(),
      from:
        readMailHeader(headers, "From") ?? readStringField(topHeaders, "from"),
      subject: readMailSubject(rawSubject),
      bodyText: textChunks.length > 0 ? textChunks.join("\n") : fallbackBody,
      bodyHtml: htmlChunks.join("\n"),
      headers,
      labels: readStringArray(readRuleRecord(messageObj, "labelIds")),
      attachments,
    },
  };
}
