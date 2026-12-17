import { createHash } from "node:crypto";
import type {
  BatchV1,
  IngestedItemV1,
  IngestionDeclarations,
} from "agent-wiki-core/ingestion";
import { opaqueCode } from "agent-wiki-core/ingestion";
import type { ExportSubject, ExportWindow, StoreEpoch } from "./feed-export.ts";
import { buildCompassBatch } from "./feed-export.ts";
import type { MailAttachmentKey, MailMessageId } from "./mail-config.ts";

const mailLocatorPrefix = "compass:mail/v1";
const mailAttachmentLocatorPrefix = "compass:mail/attachment/v1";
const mailDomainSeparator = "compass:mail:v1\0";
const mailAttachmentDomainSeparator = "compass:mail/attachment:v1\0";

export const maxMailBatchItems = 5_000;

export type MailBatchExportItem = {
  readonly mailMessageId: MailMessageId;
  readonly occurred: string;
  readonly attachmentKeys: readonly MailAttachmentKey[];
};

function formatQualifiedPartKey(key: MailAttachmentKey): string {
  switch (key.kind) {
    case "mime":
      return `mime:${key.partId}`;
    case "portal-download":
      return `download:${key.downloadUuid.toLowerCase()}`;
    default: {
      const unhandled: never = key;
      return unhandled;
    }
  }
}

function digestMailIdentity(domainInput: string): Buffer {
  return createHash("sha256").update(domainInput, "utf8").digest();
}

function buildOpaqueHash(digest: Buffer): string {
  const encoded = opaqueCode(digest);
  if (!encoded.ok) {
    throw new Error("Opaque code encoding failed for SHA-256 digest.");
  }
  return encoded.code;
}

export function buildMailSnapshotId(mailMessageId: MailMessageId): string {
  return digestMailIdentity(
    `${mailDomainSeparator}${mailMessageId.value}`,
  ).toString("hex");
}

export function buildMailAttachmentSnapshotId(
  mailMessageId: MailMessageId,
  key: MailAttachmentKey,
): string {
  return digestMailIdentity(
    `${mailAttachmentDomainSeparator}${mailMessageId.value}\0${formatQualifiedPartKey(key)}`,
  ).toString("hex");
}

export function buildMailLocator(mailMessageId: MailMessageId): string {
  const code = buildOpaqueHash(
    digestMailIdentity(`${mailDomainSeparator}${mailMessageId.value}`),
  );
  return `${mailLocatorPrefix}.${code}`;
}

export function buildMailAttachmentLocator(
  mailMessageId: MailMessageId,
  key: MailAttachmentKey,
): string {
  const code = buildOpaqueHash(
    digestMailIdentity(
      `${mailAttachmentDomainSeparator}${mailMessageId.value}\0${formatQualifiedPartKey(key)}`,
    ),
  );
  return `${mailAttachmentLocatorPrefix}.${code}`;
}

function buildMailBatchItemId(mailMessageId: MailMessageId): string {
  const code = buildOpaqueHash(
    digestMailIdentity(`${mailDomainSeparator}${mailMessageId.value}`),
  );
  return `mail-${code}`;
}

function buildMailAttachmentBatchItemId(
  mailMessageId: MailMessageId,
  key: MailAttachmentKey,
): string {
  const code = buildOpaqueHash(
    digestMailIdentity(
      `${mailAttachmentDomainSeparator}${mailMessageId.value}\0${formatQualifiedPartKey(key)}`,
    ),
  );
  return `mail-attachment-${code}`;
}

function appendMailBatchItem(
  item: MailBatchExportItem,
  subjectFields: { readonly record: string } | { readonly party: string },
  seenIds: Set<string>,
  batchItems: IngestedItemV1[],
): void {
  const mailItemId = buildMailBatchItemId(item.mailMessageId);
  if (!seenIds.has(mailItemId)) {
    seenIds.add(mailItemId);
    batchItems.push({
      id: mailItemId,
      kind: "mail-item",
      channel: "mail",
      ...subjectFields,
      locator: buildMailLocator(item.mailMessageId),
      occurred: item.occurred,
    });
  }
  for (const key of item.attachmentKeys) {
    const attachmentItemId = buildMailAttachmentBatchItemId(
      item.mailMessageId,
      key,
    );
    if (seenIds.has(attachmentItemId)) continue;
    seenIds.add(attachmentItemId);
    batchItems.push({
      id: attachmentItemId,
      kind: "mail-attachment",
      channel: "mail",
      ...subjectFields,
      locator: buildMailAttachmentLocator(item.mailMessageId, key),
      occurred: item.occurred,
    });
  }
}

export function buildMailExportBatch(input: {
  readonly items: readonly MailBatchExportItem[];
  readonly window: ExportWindow;
  readonly subject: ExportSubject;
  readonly storeEpoch?: StoreEpoch;
  readonly maxItems?: number;
  readonly declarations?: IngestionDeclarations;
}):
  | { readonly ok: true; readonly value: BatchV1 }
  | {
      readonly ok: false;
      readonly truncated: boolean;
      readonly reason: string;
    } {
  const limit = input.maxItems ?? maxMailBatchItems;
  const subjectFields =
    input.subject.kind === "record"
      ? { record: input.subject.record }
      : { party: input.subject.party };
  const batchItems: IngestedItemV1[] = [];
  const seenIds = new Set<string>();

  for (const item of input.items) {
    appendMailBatchItem(item, subjectFields, seenIds, batchItems);
    if (batchItems.length > limit) {
      return {
        ok: false,
        truncated: true,
        reason: `Mail export exceeded the maximum BatchV1 item limit (${String(limit)} items).`,
      };
    }
  }

  const checked = buildCompassBatch({
    items: batchItems,
    window: input.window,
    subject: input.subject,
    ...(input.storeEpoch === undefined ? {} : { storeEpoch: input.storeEpoch }),
    ...(input.declarations === undefined
      ? {}
      : { declarations: input.declarations }),
  });
  if (!checked.ok) {
    return { ok: false, truncated: false, reason: checked.reason };
  }
  return { ok: true, value: checked.value };
}

export function buildDeadLetterKey(
  originKind: "gog" | "eml-folder",
  sourceMessageId: string,
  mailMessageId: MailMessageId | null,
): string {
  return mailMessageId !== null
    ? mailMessageId.value
    : `${originKind}:${sourceMessageId}`;
}
