import {
  limitArchiveText,
  readArchiveJson,
} from "./ingestion-archive-store.ts";
import type {
  MailAttachmentKey,
  MailMessageId,
  PortalStubId,
  SchoolId,
} from "./mail-config.ts";
import { redactedMailText } from "./mail-policy.ts";
import type { FeedItemId, RuleCheck } from "./rules.ts";
import { readRuleRecord } from "./rules.ts";

export const maxArchiveJsonBytes = 10 * 1024 * 1024;
const maxDeadLetterTextLength = 300;

export type MailItemSnapshotRecord = {
  readonly version: 1;
  readonly kind: "mail-item";
  readonly locator: string;
  readonly mailMessageId: string;
  readonly occurred: string;
  readonly from: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly schoolId: string | null;
};

export type MailAttachmentSnapshotRecord = {
  readonly version: 1;
  readonly kind: "mail-attachment";
  readonly locator: string;
  readonly parentLocator: string;
  readonly mailMessageId: string;
  readonly attachmentKey: MailAttachmentKey;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fingerprint: string;
  readonly occurred: string;
};

type PortalStubStateWire =
  | { readonly status: "open" }
  | {
      readonly status: "resolved";
      readonly fingerprint: string;
      readonly resolvedAt: string;
      readonly locator: string;
    };

export type PortalStubRecord =
  | {
      readonly stubId: string;
      readonly kind: "news-stub";
      readonly feedItemId: number;
      readonly feedLocator: string;
      readonly title: string;
      readonly occurred: string;
      readonly mailMessageId: string;
      readonly schoolId: string;
      readonly state: PortalStubStateWire;
    }
  | {
      readonly stubId: string;
      readonly kind: "portal-download";
      readonly downloadUuid: string;
      readonly name: string;
      readonly parentMailLocator: string;
      readonly occurred: string;
      readonly mailMessageId: string;
      readonly state: PortalStubStateWire;
    };

export type DeadLetterEntry = {
  readonly key: string;
  readonly code: string;
  readonly reason: string;
  readonly sourceMessageId: string;
  readonly mailMessageId: string | null;
  readonly from: string;
  readonly subject: string;
  readonly occurred: string;
  readonly recordedAt: string;
};

export type PortalStubArchiveInput =
  | {
      readonly stubId: PortalStubId;
      readonly kind: "news-stub";
      readonly feedItemId: FeedItemId;
      readonly feedLocator: string;
      readonly title: string;
      readonly occurred: string;
      readonly mailMessageId: MailMessageId;
      readonly schoolId: SchoolId;
    }
  | {
      readonly stubId: PortalStubId;
      readonly kind: "portal-download";
      readonly downloadUuid: string;
      readonly name: string;
      readonly parentMailLocator: string;
      readonly occurred: string;
      readonly mailMessageId: MailMessageId;
    };

export function formatDeadLetterText(raw: string): string {
  return limitArchiveText(
    redactedMailText(raw).replace(/\s+/g, " ").trim(),
    maxDeadLetterTextLength,
  );
}

function parseDeadLetterEntry(raw: unknown): DeadLetterEntry | null {
  const key = readRuleRecord(raw, "key");
  const code = readRuleRecord(raw, "code");
  const reason = readRuleRecord(raw, "reason");
  const sourceMessageId = readRuleRecord(raw, "sourceMessageId");
  const mailMessageId = readRuleRecord(raw, "mailMessageId");
  const from = readRuleRecord(raw, "from");
  const subject = readRuleRecord(raw, "subject");
  const occurred = readRuleRecord(raw, "occurred");
  const recordedAt = readRuleRecord(raw, "recordedAt");
  if (
    typeof key !== "string" ||
    typeof code !== "string" ||
    typeof reason !== "string" ||
    typeof sourceMessageId !== "string" ||
    (mailMessageId !== null && typeof mailMessageId !== "string") ||
    typeof from !== "string" ||
    typeof subject !== "string" ||
    typeof occurred !== "string" ||
    typeof recordedAt !== "string"
  ) {
    return null;
  }
  return {
    key,
    code,
    reason,
    sourceMessageId,
    mailMessageId,
    from,
    subject,
    occurred,
    recordedAt,
  };
}

function parsePortalStubState(raw: unknown): PortalStubStateWire | null {
  const status = readRuleRecord(raw, "status");
  if (status === "open") return { status: "open" };
  if (status !== "resolved") return null;
  const fingerprint = readRuleRecord(raw, "fingerprint");
  const resolvedAt = readRuleRecord(raw, "resolvedAt");
  const locator = readRuleRecord(raw, "locator");
  if (
    typeof fingerprint !== "string" ||
    typeof resolvedAt !== "string" ||
    typeof locator !== "string"
  ) {
    return null;
  }
  return { status: "resolved", fingerprint, resolvedAt, locator };
}

function parseNewsStubWire(
  raw: unknown,
  common: {
    readonly stubId: string;
    readonly occurred: string;
    readonly mailMessageId: string;
    readonly state: PortalStubStateWire;
  },
): PortalStubRecord | null {
  const feedItemId = readRuleRecord(raw, "feedItemId");
  const feedLocator = readRuleRecord(raw, "feedLocator");
  const title = readRuleRecord(raw, "title");
  const schoolId = readRuleRecord(raw, "schoolId");
  if (
    typeof feedItemId !== "number" ||
    typeof feedLocator !== "string" ||
    typeof title !== "string" ||
    typeof schoolId !== "string"
  ) {
    return null;
  }
  return {
    ...common,
    kind: "news-stub",
    feedItemId,
    feedLocator,
    title,
    schoolId,
  };
}

function parseDownloadStubWire(
  raw: unknown,
  common: {
    readonly stubId: string;
    readonly occurred: string;
    readonly mailMessageId: string;
    readonly state: PortalStubStateWire;
  },
): PortalStubRecord | null {
  const downloadUuid = readRuleRecord(raw, "downloadUuid");
  const name = readRuleRecord(raw, "name");
  const parentMailLocator = readRuleRecord(raw, "parentMailLocator");
  if (
    typeof downloadUuid !== "string" ||
    typeof name !== "string" ||
    typeof parentMailLocator !== "string"
  ) {
    return null;
  }
  return {
    ...common,
    kind: "portal-download",
    downloadUuid,
    name,
    parentMailLocator,
  };
}

function parsePortalStubWire(raw: unknown): PortalStubRecord | null {
  const stubId = readRuleRecord(raw, "stubId");
  const kind = readRuleRecord(raw, "kind");
  const occurred = readRuleRecord(raw, "occurred");
  const mailMessageId = readRuleRecord(raw, "mailMessageId");
  const state = parsePortalStubState(readRuleRecord(raw, "state"));
  if (
    typeof stubId !== "string" ||
    typeof occurred !== "string" ||
    typeof mailMessageId !== "string" ||
    state === null
  ) {
    return null;
  }
  const common = { stubId, occurred, mailMessageId, state };
  if (kind === "news-stub") return parseNewsStubWire(raw, common);
  if (kind === "portal-download") return parseDownloadStubWire(raw, common);
  return null;
}

export async function readDeadLetters(
  deadLetterPath: string,
): Promise<RuleCheck<readonly DeadLetterEntry[]>> {
  const loaded = await readArchiveJson(deadLetterPath, maxArchiveJsonBytes);
  if (loaded.kind === "missing") return { ok: true, value: [] };
  if (loaded.kind === "error") return { ok: false, reason: loaded.reason };
  const rawEntries = readRuleRecord(loaded.value, "entries");
  if (!Array.isArray(rawEntries)) {
    return {
      ok: false,
      reason: `Archive dead-letter index at ${deadLetterPath} is malformed.`,
    };
  }
  const entries: DeadLetterEntry[] = [];
  for (const rawEntry of rawEntries) {
    const parsed = parseDeadLetterEntry(rawEntry);
    if (parsed === null) {
      return {
        ok: false,
        reason: `Archive dead-letter index at ${deadLetterPath} contains an invalid entry.`,
      };
    }
    entries.push(parsed);
  }
  return { ok: true, value: entries };
}

export async function readPortalStubs(
  stubsPath: string,
): Promise<RuleCheck<readonly PortalStubRecord[]>> {
  const loaded = await readArchiveJson(stubsPath, maxArchiveJsonBytes);
  if (loaded.kind === "missing") return { ok: true, value: [] };
  if (loaded.kind === "error") return { ok: false, reason: loaded.reason };
  const rawStubs = readRuleRecord(loaded.value, "stubs");
  if (!Array.isArray(rawStubs)) {
    return {
      ok: false,
      reason: `Archive portal-stubs index at ${stubsPath} is malformed.`,
    };
  }
  const stubs: PortalStubRecord[] = [];
  for (const rawStub of rawStubs) {
    const parsed = parsePortalStubWire(rawStub);
    if (parsed === null) {
      return {
        ok: false,
        reason: `Archive portal-stubs index at ${stubsPath} contains an invalid stub.`,
      };
    }
    stubs.push(parsed);
  }
  return { ok: true, value: stubs };
}

export function buildPortalStubRecord(
  input: PortalStubArchiveInput,
): PortalStubRecord {
  switch (input.kind) {
    case "news-stub":
      return {
        stubId: input.stubId.value,
        kind: "news-stub",
        feedItemId: input.feedItemId.value,
        feedLocator: input.feedLocator,
        title: redactedMailText(input.title),
        occurred: input.occurred,
        mailMessageId: input.mailMessageId.value,
        schoolId: input.schoolId.value,
        state: { status: "open" },
      };
    case "portal-download":
      return {
        stubId: input.stubId.value,
        kind: "portal-download",
        downloadUuid: input.downloadUuid.toLowerCase(),
        name: redactedMailText(input.name),
        parentMailLocator: input.parentMailLocator,
        occurred: input.occurred,
        mailMessageId: input.mailMessageId.value,
        state: { status: "open" },
      };
    default: {
      const unhandled: never = input;
      return unhandled;
    }
  }
}
