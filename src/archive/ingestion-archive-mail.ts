import { join } from "node:path";
import type {
  MailAttachmentSnapshotRecord,
  MailItemSnapshotRecord,
} from "./ingestion-archive-records.ts";
import {
  checkArchiveFolderPath,
  checkArchivePathState,
  writeArchiveJson,
} from "./ingestion-archive-store.ts";
import type {
  ContentFingerprint as ContentFingerprintType,
  MailAttachmentKey,
  MailMessageId,
} from "../mail/rules.ts";
import { ContentFingerprint } from "../mail/rules.ts";
import {
  buildMailAttachmentSnapshotId,
  buildMailSnapshotId,
} from "../mail/locator/rules.ts";
import { redactedMailText } from "../mail/locator/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";
import { readRuleRecord } from "../portal/rules.ts";

export function parseAttachmentSnapshot(
  raw: unknown,
  mailMessageId: MailMessageId,
  key: MailAttachmentKey,
  snapshotPath: string,
): RuleCheck<{
  readonly fingerprint: ContentFingerprintType;
  readonly sizeBytes: number;
  readonly contentType: string;
  readonly name: string;
}> {
  const keyRaw = readRuleRecord(raw, "attachmentKey");
  const keyOk =
    readRuleRecord(keyRaw, "kind") === key.kind &&
    (key.kind === "mime"
      ? readRuleRecord(keyRaw, "partId") === key.partId
      : readRuleRecord(keyRaw, "downloadUuid") === key.downloadUuid);
  const fingerprint = ContentFingerprint.parse(
    readRuleRecord(raw, "fingerprint"),
  );
  const sizeBytes = readRuleRecord(raw, "sizeBytes");
  const contentType = readRuleRecord(raw, "contentType");
  const name = readRuleRecord(raw, "name");
  if (
    readRuleRecord(raw, "version") !== 1 ||
    readRuleRecord(raw, "kind") !== "mail-attachment" ||
    readRuleRecord(raw, "mailMessageId") !== mailMessageId.value ||
    !keyOk ||
    !fingerprint.ok ||
    typeof sizeBytes !== "number" ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    typeof contentType !== "string" ||
    typeof name !== "string"
  ) {
    return {
      ok: false,
      reason: `Archive attachment snapshot at ${snapshotPath} is corrupt or mismatched. Repair: inspect or remove the corrupt snapshot and rerun.`,
    };
  }
  return {
    ok: true,
    value: { fingerprint: fingerprint.value, sizeBytes, contentType, name },
  };
}

export type MailArchiveAttachmentInput = {
  readonly key: MailAttachmentKey;
  readonly locator: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fingerprint: ContentFingerprint;
};

export type MailArchiveItemInput = {
  readonly mailMessageId: MailMessageId;
  readonly locator: string;
  readonly occurred: string;
  readonly from: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly schoolId: string | null;
  readonly attachments: readonly MailArchiveAttachmentInput[];
};

export type BatchWriteCheck<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly reason: string; readonly wroteAny: boolean };

async function checkBlobPresent(
  blobsDir: string,
  fingerprint: ContentFingerprint,
): Promise<RuleCheck<true>> {
  const blobState = await checkArchivePathState(
    join(blobsDir, fingerprint.value),
  );
  if (blobState.kind === "file") return { ok: true, value: true };
  return {
    ok: false,
    reason:
      blobState.kind === "error"
        ? blobState.reason
        : `Cannot write attachment snapshot before WORM CAS blob ${fingerprint.value} exists.`,
  };
}

export async function checkAttachmentBlobs(
  outDir: string,
  mailItems: readonly MailArchiveItemInput[],
): Promise<RuleCheck<string | null>> {
  const attachments = mailItems.flatMap((item) =>
    item.attachments.map((attachment) => ({ item, attachment })),
  );
  for (const { item, attachment } of attachments) {
    if (
      !Number.isSafeInteger(attachment.sizeBytes) ||
      attachment.sizeBytes < 0
    ) {
      return {
        ok: false,
        reason: `Attachment "${attachment.name}" on ${item.mailMessageId.value} has invalid sizeBytes (${String(attachment.sizeBytes)}).`,
      };
    }
  }
  if (attachments.length === 0) return { ok: true, value: null };
  const blobsDirCheck = await checkArchiveFolderPath(outDir, [
    "blobs",
    "sha256",
  ]);
  if (blobsDirCheck.kind !== "ok") {
    return {
      ok: false,
      reason:
        blobsDirCheck.kind === "error"
          ? blobsDirCheck.reason
          : "Cannot write attachment snapshot before WORM CAS blob directory exists.",
    };
  }
  for (const { attachment } of attachments) {
    const present = await checkBlobPresent(
      blobsDirCheck.path,
      attachment.fingerprint,
    );
    if (!present.ok) return present;
  }
  return { ok: true, value: blobsDirCheck.path };
}

async function writeAttachmentSnapshots(options: {
  readonly outDir: string;
  readonly item: MailArchiveItemInput;
  readonly blobsDir: string | null;
}): Promise<BatchWriteCheck<readonly string[]>> {
  if (options.item.attachments.length === 0) return { ok: true, value: [] };
  if (options.blobsDir === null) {
    return {
      ok: false,
      reason:
        "Cannot write attachment snapshot before WORM CAS blob directory exists.",
      wroteAny: false,
    };
  }
  const paths: string[] = [];
  for (const attachment of options.item.attachments) {
    const present = await checkBlobPresent(
      options.blobsDir,
      attachment.fingerprint,
    );
    if (!present.ok) {
      return { ok: false, reason: present.reason, wroteAny: paths.length > 0 };
    }
    const snapshot: MailAttachmentSnapshotRecord = {
      version: 1,
      kind: "mail-attachment",
      locator: attachment.locator,
      parentLocator: options.item.locator,
      mailMessageId: options.item.mailMessageId.value,
      attachmentKey: attachment.key,
      name: redactedMailText(attachment.name),
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      fingerprint: attachment.fingerprint.value,
      occurred: options.item.occurred,
    };
    const written = await writeArchiveJson({
      outDir: options.outDir,
      relativeSegments: ["snapshots", "mail-attachment"],
      fileName: `${buildMailAttachmentSnapshotId(options.item.mailMessageId, attachment.key)}.json`,
      payload: snapshot,
    });
    if (!written.ok) {
      return { ok: false, reason: written.reason, wroteAny: paths.length > 0 };
    }
    paths.push(written.value);
  }
  return { ok: true, value: paths };
}

export async function writeMailSnapshots(options: {
  readonly outDir: string;
  readonly mailItems: readonly MailArchiveItemInput[];
  readonly blobsDir: string | null;
}): Promise<
  BatchWriteCheck<{
    readonly mailSnapshotPaths: readonly string[];
    readonly attachmentSnapshotPaths: readonly string[];
  }>
> {
  const mailSnapshotPaths: string[] = [];
  const attachmentSnapshotPaths: string[] = [];
  for (const item of options.mailItems) {
    const mailSnapshot: MailItemSnapshotRecord = {
      version: 1,
      kind: "mail-item",
      locator: item.locator,
      mailMessageId: item.mailMessageId.value,
      occurred: item.occurred,
      from: redactedMailText(item.from),
      subject: redactedMailText(item.subject),
      bodyText: redactedMailText(item.bodyText),
      schoolId: item.schoolId,
    };
    const mailWritten = await writeArchiveJson({
      outDir: options.outDir,
      relativeSegments: ["snapshots", "mail"],
      fileName: `${buildMailSnapshotId(item.mailMessageId)}.json`,
      payload: mailSnapshot,
    });
    if (!mailWritten.ok) {
      return {
        ok: false,
        reason: mailWritten.reason,
        wroteAny:
          mailSnapshotPaths.length > 0 || attachmentSnapshotPaths.length > 0,
      };
    }
    mailSnapshotPaths.push(mailWritten.value);
    const attWritten = await writeAttachmentSnapshots({
      outDir: options.outDir,
      item,
      blobsDir: options.blobsDir,
    });
    if (!attWritten.ok) {
      return { ok: false, reason: attWritten.reason, wroteAny: true };
    }
    attachmentSnapshotPaths.push(...attWritten.value);
  }
  return { ok: true, value: { mailSnapshotPaths, attachmentSnapshotPaths } };
}
