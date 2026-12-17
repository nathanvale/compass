import { createHash } from "node:crypto";
import type {
  BatchV1,
  IngestedItemV1,
  IngestionDeclarations,
} from "agent-wiki-core/ingestion";
import { opaqueBytes, opaqueCode } from "agent-wiki-core/ingestion";
import type {
  ExportSubject,
  ExportWindow,
  StoreEpoch,
} from "../../feed/rules.ts";
import { buildCompassBatch, buildFeedLocator } from "../../feed/rules.ts";
import type { MailAttachmentKey, MailMessageId } from "../rules.ts";
import { ContentFingerprint } from "../rules.ts";
import type { FeedItemId } from "../../portal/rules.ts";

const mailLocatorPrefix = "compass:mail/v1";
const mailAttachmentLocatorPrefix = "compass:mail/attachment/v1";
const captureLocatorPrefix = "compass-capture:item/v1";
const feedLocatorPrefix = "compass:feed/v1.";
const mailDomainSeparator = "compass:mail:v1\0";
const mailAttachmentDomainSeparator = "compass:mail/attachment:v1\0";
const mailOrCaptureLocatorPattern =
  /^(compass:mail|compass:mail\/attachment|compass-capture:item)\/v([1-9][0-9]*)\.([a-z][a-z0-9]{0,199})$/;

export const maxMailBatchItems = 5_000;

export type MailBatchExportItem = {
  readonly mailMessageId: MailMessageId;
  readonly occurred: string;
  readonly attachmentKeys: readonly MailAttachmentKey[];
};

export type ResolvedStubExportItem =
  | {
      readonly kind: "news-stub";
      readonly feedItemId: FeedItemId;
      readonly occurred: string;
    }
  | {
      readonly kind: "portal-download";
      readonly mailMessageId: MailMessageId;
      readonly downloadUuid: string;
      readonly occurred: string;
    };

type CaptureBatchExportItem = {
  readonly fingerprint: ContentFingerprint;
  readonly occurred: string;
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

export function buildCaptureLocator(fingerprint: ContentFingerprint): string {
  const code = buildOpaqueHash(Buffer.from(fingerprint.value, "hex"));
  return `${captureLocatorPrefix}.${code}`;
}

type DecodedMailOrCaptureLocator =
  | { readonly kind: "mail"; readonly snapshotId: string }
  | { readonly kind: "mail-attachment"; readonly snapshotId: string }
  | { readonly kind: "capture"; readonly fingerprint: ContentFingerprint }
  | { readonly kind: "version-unknown" }
  | { readonly kind: "invalid"; readonly reason: string };

export function parseMailCaptureLocator(
  locator: string,
): DecodedMailOrCaptureLocator {
  const match = mailOrCaptureLocatorPattern.exec(locator);
  if (match === null) {
    return {
      kind: "invalid",
      reason:
        "Locator does not match compass:mail, compass:mail/attachment, or compass-capture:item v<N>.<opaqueCode>.",
    };
  }
  const family = match[1];
  const versionText = match[2];
  const code = match[3];
  if (versionText !== "1") return { kind: "version-unknown" };
  if (family === undefined || code === undefined) {
    return { kind: "invalid", reason: "Locator is missing opaque code." };
  }
  const decoded = opaqueBytes(code);
  if (!decoded.ok || decoded.bytes.byteLength !== 32) {
    return {
      kind: "invalid",
      reason: "Locator opaque code is not a valid 32-byte SHA-256 payload.",
    };
  }
  const reencoded = opaqueCode(decoded.bytes);
  if (!reencoded.ok || `${family}/v1.${reencoded.code}` !== locator) {
    return {
      kind: "invalid",
      reason: "Locator opaque code is not canonical.",
    };
  }
  const hexDigest = Buffer.from(decoded.bytes).toString("hex");
  if (family === "compass:mail") {
    return { kind: "mail", snapshotId: hexDigest };
  }
  if (family === "compass:mail/attachment") {
    return { kind: "mail-attachment", snapshotId: hexDigest };
  }
  const parsedFingerprint = ContentFingerprint.parse(hexDigest);
  if (!parsedFingerprint.ok) {
    return { kind: "invalid", reason: parsedFingerprint.reason };
  }
  return { kind: "capture", fingerprint: parsedFingerprint.value };
}

function buildCaptureItemId(fingerprint: ContentFingerprint): string {
  const code = buildOpaqueHash(Buffer.from(fingerprint.value, "hex"));
  return `capture-${code}`;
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

function appendResolvedStubItem(
  stub: ResolvedStubExportItem,
  subjectFields: { readonly record: string } | { readonly party: string },
  seenIds: Set<string>,
  batchItems: IngestedItemV1[],
): void {
  if (stub.kind === "news-stub") {
    const feedLocator = buildFeedLocator(stub.feedItemId);
    const opaquePart = feedLocator.slice(feedLocatorPrefix.length);
    const entryId = `feed-${opaquePart}`;
    if (seenIds.has(entryId)) return;
    seenIds.add(entryId);
    batchItems.push({
      id: entryId,
      kind: "feed-item",
      channel: "mail",
      ...subjectFields,
      locator: feedLocator,
      occurred: stub.occurred,
    });
    return;
  }
  const key: MailAttachmentKey = {
    kind: "portal-download",
    downloadUuid: stub.downloadUuid.toLowerCase(),
  };
  const attachmentItemId = buildMailAttachmentBatchItemId(
    stub.mailMessageId,
    key,
  );
  if (seenIds.has(attachmentItemId)) return;
  seenIds.add(attachmentItemId);
  batchItems.push({
    id: attachmentItemId,
    kind: "mail-attachment",
    channel: "mail",
    ...subjectFields,
    locator: buildMailAttachmentLocator(stub.mailMessageId, key),
    occurred: stub.occurred,
  });
}

function buildBatchSubjectFields(
  subject: ExportSubject,
): { readonly record: string } | { readonly party: string } {
  return subject.kind === "record"
    ? { record: subject.record }
    : { party: subject.party };
}

function finalizeExportBatch(
  source: "compass" | "compass-capture",
  items: readonly IngestedItemV1[],
  input: ExportBatchBaseInput,
): ExportBatchResult {
  const checked = buildCompassBatch({
    source,
    items,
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

type ExportBatchBaseInput = {
  readonly window: ExportWindow;
  readonly subject: ExportSubject;
  readonly storeEpoch?: StoreEpoch;
  readonly maxItems?: number;
  readonly declarations?: IngestionDeclarations;
};

type ExportBatchResult =
  | { readonly ok: true; readonly value: BatchV1 }
  | {
      readonly ok: false;
      readonly truncated: boolean;
      readonly reason: string;
    };

function createBatchAccumulator(input: ExportBatchBaseInput) {
  const batchItems: IngestedItemV1[] = [];
  return {
    limit: input.maxItems ?? maxMailBatchItems,
    subjectFields: buildBatchSubjectFields(input.subject),
    batchItems,
    seenIds: new Set<string>(),
  };
}

export function buildMailExportBatch(
  input: ExportBatchBaseInput & {
    readonly items: readonly MailBatchExportItem[];
    readonly resolvedStubs?: readonly ResolvedStubExportItem[];
  },
): ExportBatchResult {
  const { limit, subjectFields, batchItems, seenIds } =
    createBatchAccumulator(input);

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

  for (const stub of input.resolvedStubs ?? []) {
    appendResolvedStubItem(stub, subjectFields, seenIds, batchItems);
    if (batchItems.length > limit) {
      return {
        ok: false,
        truncated: true,
        reason: `Mail export exceeded the maximum BatchV1 item limit (${String(limit)} items).`,
      };
    }
  }

  return finalizeExportBatch("compass", batchItems, input);
}

export function buildCaptureExportBatch(
  input: ExportBatchBaseInput & {
    readonly items: readonly CaptureBatchExportItem[];
  },
): ExportBatchResult {
  const { limit, subjectFields, batchItems, seenIds } =
    createBatchAccumulator(input);

  for (const item of input.items) {
    const itemId = buildCaptureItemId(item.fingerprint);
    if (seenIds.has(itemId)) continue;
    seenIds.add(itemId);
    batchItems.push({
      id: itemId,
      kind: "captured-item",
      channel: "capture",
      ...subjectFields,
      locator: buildCaptureLocator(item.fingerprint),
      occurred: item.occurred,
    });
    if (batchItems.length > limit) {
      return {
        ok: false,
        truncated: true,
        reason: `Capture export exceeded the maximum BatchV1 item limit (${String(limit)} items).`,
      };
    }
  }

  return finalizeExportBatch("compass-capture", batchItems, input);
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

const secretQueryParamNames = new Set(["accesstoken", "userid", "token"]);
const webAddressPattern = /https?:\/\/[^\s"'<>]+/gi;
const querySecretFallbackPattern =
  /([?&])(?:accessToken|userId)=[^&#\s"'<>]*/gi;

export function readMailText(input: string): string {
  return input
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&");
}

function stripSingleWebAddress(rawAddress: string): string {
  const decoded = readMailText(rawAddress);
  try {
    const parsed = new URL(decoded);
    const keysToDelete: string[] = [];
    for (const key of parsed.searchParams.keys()) {
      const normalizedKey = key.toLowerCase().replace(/^(?:amp;)+/, "");
      if (secretQueryParamNames.has(normalizedKey)) {
        keysToDelete.push(key);
      }
    }
    if (keysToDelete.length === 0) return rawAddress;
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return decoded.replace(querySecretFallbackPattern, "");
  }
}

export function redactedMailText(input: string): string {
  const replaced = input.replace(webAddressPattern, (matched) =>
    stripSingleWebAddress(matched),
  );
  return replaced.replace(querySecretFallbackPattern, "");
}
