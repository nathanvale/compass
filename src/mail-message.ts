import type { MailAttachmentTarget, MailMessage } from "./mail-attachment.ts";
import { checkMailAttachment } from "./mail-attachment.ts";
import type { SourceMessageId } from "./mail-config.ts";
import { EpochMs, MailMessageId } from "./mail-config.ts";
import type { MailHeaderEntry } from "./mail-folder-message.ts";
import {
  readMailHeader,
  readMailSubject,
  readMailTextPart,
} from "./mail-folder-message.ts";
import { checkProgramArg } from "./mail-program-rules.ts";
import { readMailDataBytes } from "./mail-text.ts";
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

type CollectAttachmentOutcome =
  | { readonly status: "handled" }
  | { readonly status: "not-attachment" }
  | { readonly status: "invalid"; readonly reason: string };

function collectGogRemoteAttachment(options: {
  readonly attachmentId: string;
  readonly isAttachment: boolean;
  readonly partId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly body: unknown;
  readonly sourceMessageId: SourceMessageId;
  readonly attachments: MailAttachmentTarget[];
}): CollectAttachmentOutcome {
  if (!options.isAttachment) return { status: "handled" };
  if (!checkProgramArg(options.attachmentId)) {
    return {
      status: "invalid",
      reason:
        "gog gmail get contains unsafe attachmentId. Repair: inspect the raw message payload and retry.",
    };
  }
  options.attachments.push({
    sourceMessageId: options.sourceMessageId,
    key: { kind: "mime", partId: options.partId || options.attachmentId },
    payload: { kind: "remote", attachmentId: options.attachmentId },
    filename: options.filename || options.partId || options.attachmentId,
    contentType: options.mimeType || "application/octet-stream",
    sizeBytes: readSafeSize(options.body),
  });
  return { status: "handled" };
}

function collectGogInlineAttachment(options: {
  readonly bodyData: string;
  readonly partId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sourceMessageId: SourceMessageId;
  readonly attachments: MailAttachmentTarget[];
}): CollectAttachmentOutcome {
  const decoded = readMailDataBytes(options.bodyData);
  if (decoded === null) {
    return {
      status: "invalid",
      reason:
        "gog gmail get contains invalid base64url attachment data. Repair: inspect the raw message attachment payload and retry.",
    };
  }
  options.attachments.push({
    sourceMessageId: options.sourceMessageId,
    key: {
      kind: "mime",
      partId: options.partId || `inline-${String(options.attachments.length)}`,
    },
    payload: { kind: "inline", encodedData: options.bodyData },
    filename: options.filename || options.partId || "attachment",
    contentType: options.mimeType || "application/octet-stream",
    sizeBytes: decoded.byteLength,
  });
  return { status: "handled" };
}

function collectGogPartAttachment(options: {
  readonly part: unknown;
  readonly body: unknown;
  readonly headers: readonly MailHeaderEntry[];
  readonly mimeType: string;
  readonly sourceMessageId: SourceMessageId;
  readonly inRelated: boolean;
  readonly attachments: MailAttachmentTarget[];
}): CollectAttachmentOutcome {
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
  if (attachmentId.length > 0) {
    return collectGogRemoteAttachment({
      attachmentId,
      isAttachment,
      partId,
      filename,
      mimeType: options.mimeType,
      body: options.body,
      sourceMessageId: options.sourceMessageId,
      attachments: options.attachments,
    });
  }
  const rawBodyData = readRuleRecord(options.body, "data");
  if (rawBodyData !== undefined && typeof rawBodyData !== "string") {
    return {
      status: "invalid",
      reason:
        "gog gmail get body.data must be a string. Repair: inspect the raw message payload and retry.",
    };
  }
  if (
    typeof rawBodyData === "string" &&
    rawBodyData.length > 0 &&
    isAttachment
  ) {
    return collectGogInlineAttachment({
      bodyData: rawBodyData,
      partId,
      filename,
      mimeType: options.mimeType,
      sourceMessageId: options.sourceMessageId,
      attachments: options.attachments,
    });
  }
  return { status: "not-attachment" };
}

type WalkPartsOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function collectGogTextPart(options: {
  readonly mimeLower: string;
  readonly body: unknown;
  readonly headers: readonly MailHeaderEntry[];
  readonly textChunks: string[];
  readonly htmlChunks: string[];
}): WalkPartsOutcome {
  if (options.mimeLower !== "text/plain" && options.mimeLower !== "text/html") {
    return { ok: true };
  }
  const rawData = readRuleRecord(options.body, "data");
  if (rawData !== undefined && typeof rawData !== "string") {
    return {
      ok: false,
      reason:
        "gog gmail get body.data must be a string. Repair: inspect the raw message payload and retry.",
    };
  }
  if (rawData === undefined || rawData.length === 0) return { ok: true };
  const decodedBytes = readMailDataBytes(rawData);
  if (decodedBytes === null) {
    return {
      ok: false,
      reason:
        "gog gmail get contains invalid base64url body data. Repair: inspect the raw message body payload and retry.",
    };
  }
  const decoded = readMailTextPart(
    decodedBytes,
    readMailHeader(options.headers, "Content-Type"),
  );
  if (options.mimeLower === "text/plain") options.textChunks.push(decoded);
  else options.htmlChunks.push(decoded);
  return { ok: true };
}

function walkGogParts(options: {
  readonly part: unknown;
  readonly sourceMessageId: SourceMessageId;
  readonly inRelated: boolean;
  readonly depth: number;
  readonly textChunks: string[];
  readonly htmlChunks: string[];
  readonly attachments: MailAttachmentTarget[];
}): WalkPartsOutcome {
  if (options.depth > maxMimeDepth) {
    return {
      ok: false,
      reason:
        "gog gmail get MIME nesting exceeded depth. Repair: inspect the raw message MIME structure.",
    };
  }
  const mimeType = readStringField(options.part, "mimeType");
  const mimeLower = mimeType.toLowerCase();
  const headers = readHeadersList(readRuleRecord(options.part, "headers"));
  const body = readRuleRecord(options.part, "body");
  const outcome = collectGogPartAttachment({
    part: options.part,
    body,
    headers,
    mimeType,
    sourceMessageId: options.sourceMessageId,
    inRelated: options.inRelated,
    attachments: options.attachments,
  });
  if (outcome.status === "invalid") {
    return { ok: false, reason: outcome.reason };
  }
  if (outcome.status === "not-attachment") {
    const textOutcome = collectGogTextPart({
      mimeLower,
      body,
      headers,
      textChunks: options.textChunks,
      htmlChunks: options.htmlChunks,
    });
    if (!textOutcome.ok) return textOutcome;
  }
  const children = readRuleRecord(options.part, "parts");
  if (!Array.isArray(children)) return { ok: true };
  const childInRelated =
    options.inRelated || mimeLower.startsWith("multipart/related");
  for (const child of children) {
    const childOutcome = walkGogParts({
      ...options,
      part: child,
      inRelated: childInRelated,
      depth: options.depth + 1,
    });
    if (!childOutcome.ok) return childOutcome;
  }
  return { ok: true };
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
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {
      ok: false,
      reason:
        "gog gmail get returned invalid JSON. Repair: check gog CLI output and retry.",
    };
  }
  const messageObj = readRuleRecord(parsed, "message");
  const internalDate = EpochMs.parse(
    readRuleRecord(messageObj, "internalDate"),
  );
  if (!internalDate.ok) {
    return {
      ok: false,
      reason: `gog gmail get missing valid internalDate: ${internalDate.reason} Repair: inspect the raw message metadata and retry.`,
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
  if (payload !== undefined) {
    const walked = walkGogParts({
      part: payload,
      sourceMessageId,
      inRelated: false,
      depth: 0,
      textChunks,
      htmlChunks,
      attachments,
    });
    if (!walked.ok) return walked;
  }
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
