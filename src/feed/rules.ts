import type {
  BatchV1,
  IngestedItemV1,
  IngestionDeclarations,
} from "agent-wiki-core/ingestion";
import { checkBatch, opaqueBytes, opaqueCode } from "agent-wiki-core/ingestion";
import type { FeedItem } from "../portal/rules.ts";
import type { FeedWindow } from "../portal/window/rules.ts";
import { readWindowText } from "../portal/window/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";
import { AttachmentId, FeedItemId, readRuleRecord } from "../portal/rules.ts";

const defaultLookbackDaysValue = 7;
const maxLookbackDaysValue = 30;
const millisecondsPerDay = 86_400_000;
const partyKeyPattern = /^pk1_[0-9a-f]{64}$/;
const controlCharacterPattern = /\p{Cc}/u;
const loneSurrogatePattern =
  /(?:^|[^\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?:$|[^\udc00-\udfff])/;
const compassLocatorPattern =
  /^compass:(feed|attachment)\/v([1-9][0-9]*)\.([a-z][a-z0-9]{0,199})$/;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export const feedIngestionDeclarations: IngestionDeclarations = {
  families: ["person", "family", "school", "organisation"],
  sources: {
    compass: {
      channels: ["portal", "mail"],
      countName: { one: "notice", many: "notices" },
      locator: {
        identity: "source-id",
        versions: [1],
      },
    },
    "compass-capture": {
      channels: ["capture"],
      countName: { one: "capture", many: "captures" },
      locator: {
        identity: "content",
        versions: [1],
      },
    },
  },
  kinds: {
    "feed-item": { text: false },
    attachment: { text: false },
    "mail-item": { text: false },
    "mail-attachment": { text: false },
    "captured-item": { text: false },
  },
};

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

function parseNonNegativeInteger(
  raw: unknown,
  label: string,
): RuleCheck<number> {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0
      ? succeed(raw)
      : fail(`${label} must be a non-negative safe integer.`);
  }
  if (typeof raw === "string" && /^(?:0|[1-9][0-9]*)$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0
      ? succeed(parsed)
      : fail(`${label} must be a non-negative safe integer.`);
  }
  return fail(`${label} must be a non-negative safe integer.`);
}

export class IsoTimestamp {
  readonly #iso: string;
  readonly value: string;
  readonly epochMs: number;
  readonly toString: () => string;
  readonly toJSON: () => string;

  private constructor(iso: string, epochMs: number) {
    this.#iso = iso;
    this.value = iso;
    this.epochMs = epochMs;
    this.toString = (): string => this.#iso;
    this.toJSON = (): string => this.#iso;
  }

  static readonly parse = (raw: unknown): RuleCheck<IsoTimestamp> => {
    const parsed = readWindowText(raw, "ISO timestamp");
    if (!parsed.ok) return parsed;
    return succeed(new IsoTimestamp(parsed.value.iso, parsed.value.epochMs));
  };
}

class LookbackDays {
  readonly #days: number;
  readonly value: number;
  readonly toJSON: () => number;

  private constructor(days: number) {
    this.#days = days;
    this.value = days;
    this.toJSON = (): number => this.#days;
  }

  static readonly defaultDays = defaultLookbackDaysValue;

  static readonly parse = (raw: unknown): RuleCheck<LookbackDays> => {
    const parsed = parseNonNegativeInteger(raw, "Lookback days");
    if (!parsed.ok) return parsed;
    if (parsed.value > maxLookbackDaysValue) {
      return fail(
        `Lookback days must be an integer between 0 and ${String(maxLookbackDaysValue)}.`,
      );
    }
    return succeed(new LookbackDays(parsed.value));
  };
}

export class StoreEpoch {
  readonly #epoch: number;
  readonly value: number;
  readonly toJSON: () => number;

  private constructor(epoch: number) {
    this.#epoch = epoch;
    this.value = epoch;
    this.toJSON = (): number => this.#epoch;
  }

  static readonly parse = (raw: unknown): RuleCheck<StoreEpoch> => {
    const parsed = parseNonNegativeInteger(raw, "Store epoch");
    if (!parsed.ok) return parsed;
    return succeed(new StoreEpoch(parsed.value));
  };
}

export class ExportWindow {
  readonly #until: IsoTimestamp;
  readonly #effectiveSince: IsoTimestamp;
  readonly since: IsoTimestamp;
  readonly until: IsoTimestamp;
  readonly lookbackDays: LookbackDays;
  readonly effectiveSince: IsoTimestamp;
  readonly toFeedWindow: () => FeedWindow;

  private constructor(
    since: IsoTimestamp,
    until: IsoTimestamp,
    lookbackDays: LookbackDays,
    effectiveSince: IsoTimestamp,
  ) {
    this.#until = until;
    this.#effectiveSince = effectiveSince;
    this.since = since;
    this.until = until;
    this.lookbackDays = lookbackDays;
    this.effectiveSince = effectiveSince;
    this.toFeedWindow = (): FeedWindow => ({
      since: this.#effectiveSince.value,
      sinceMs: this.#effectiveSince.epochMs,
      until: this.#until.value,
      untilMs: this.#until.epochMs,
    });
  }

  static readonly parse = (raw: unknown): RuleCheck<ExportWindow> => {
    const sinceResult = IsoTimestamp.parse(readRuleRecord(raw, "since"));
    if (!sinceResult.ok) return fail(`--since: ${sinceResult.reason}`);
    const untilResult = IsoTimestamp.parse(readRuleRecord(raw, "until"));
    if (!untilResult.ok) return fail(`--until: ${untilResult.reason}`);
    if (sinceResult.value.epochMs >= untilResult.value.epochMs) {
      return fail(
        "Window start (--since) must be strictly earlier than window end (--until).",
      );
    }
    const rawLookback = readRuleRecord(raw, "lookbackDays");
    const lookbackResult = LookbackDays.parse(
      rawLookback === undefined ? LookbackDays.defaultDays : rawLookback,
    );
    if (!lookbackResult.ok) return lookbackResult;
    const effectiveMs =
      sinceResult.value.epochMs -
      lookbackResult.value.value * millisecondsPerDay;
    const effectiveIso = new Date(effectiveMs).toISOString();
    const effectiveResult = IsoTimestamp.parse(effectiveIso);
    if (!effectiveResult.ok) {
      return fail("Derived effectiveSince timestamp is out of ISO-8601 range.");
    }
    return succeed(
      new ExportWindow(
        sinceResult.value,
        untilResult.value,
        lookbackResult.value,
        effectiveResult.value,
      ),
    );
  };
}

export type ExportSubject =
  | { readonly kind: "record"; readonly record: string }
  | { readonly kind: "party"; readonly party: string };

export function parseExportSubject(raw: unknown): RuleCheck<ExportSubject> {
  const rawRecord = readRuleRecord(raw, "record");
  const rawParty = readRuleRecord(raw, "party");
  const hasRecord = rawRecord !== undefined;
  const hasParty = rawParty !== undefined;
  if (hasRecord && hasParty) {
    return fail(
      "Pass either --record or --party, never both in the same export.",
    );
  }
  if (!hasRecord && !hasParty) {
    return fail("Pass exactly one of --record or --party.");
  }
  if (hasRecord) {
    if (
      typeof rawRecord !== "string" ||
      rawRecord.length === 0 ||
      rawRecord.trim() !== rawRecord ||
      controlCharacterPattern.test(rawRecord) ||
      loneSurrogatePattern.test(rawRecord)
    ) {
      return fail(
        "--record must be a non-empty record ID without leading/trailing whitespace or control characters.",
      );
    }
    const recordCheck = checkBatch(
      {
        version: 1,
        source: "compass",
        window: {
          from: "2000-01-01T00:00:00Z",
          through: "2000-01-02T00:00:00Z",
        },
        records: [rawRecord],
        items: [],
      },
      feedIngestionDeclarations,
    );
    if (!recordCheck.ok) {
      const summary = recordCheck.findings
        .map((finding) => `${finding.position}:${finding.kind}`)
        .join(", ");
      return fail(`--record is not a valid BatchV1 record ID (${summary}).`);
    }
    return succeed({ kind: "record", record: rawRecord });
  }
  if (typeof rawParty !== "string" || !partyKeyPattern.test(rawParty)) {
    return fail(
      "--party must be a valid party key matching pk1_<64 lowercase hex characters>.",
    );
  }
  return succeed({ kind: "party", party: rawParty });
}

function encodeOpaqueId(numericId: number): string {
  const encoded = opaqueCode(utf8Encoder.encode(String(numericId)));
  if (!encoded.ok) {
    throw new Error(`Opaque code encoding failed for ID ${String(numericId)}.`);
  }
  return encoded.code;
}

export function buildFeedLocator(feedItemId: FeedItemId): string {
  return `compass:feed/v1.${encodeOpaqueId(feedItemId.value)}`;
}

export function buildAttachmentLocator(attachmentId: AttachmentId): string {
  return `compass:attachment/v1.${encodeOpaqueId(attachmentId.value)}`;
}

type DecodedCompassLocator =
  | { readonly kind: "feed"; readonly feedItemId: FeedItemId }
  | { readonly kind: "attachment"; readonly attachmentId: AttachmentId }
  | { readonly kind: "version-unknown" }
  | { readonly kind: "invalid"; readonly reason: string };

export function parseSourceLocator(locator: string): DecodedCompassLocator {
  const match = compassLocatorPattern.exec(locator);
  if (match === null) {
    return {
      kind: "invalid",
      reason:
        "Locator does not match compass:{feed|attachment}/v<N>.<opaqueCode>.",
    };
  }
  const kind = match[1];
  const versionText = match[2];
  const code = match[3];
  if (versionText !== "1") return { kind: "version-unknown" };
  if (code === undefined) {
    return { kind: "invalid", reason: "Locator is missing opaque code." };
  }
  const decoded = opaqueBytes(code);
  if (!decoded.ok) {
    return {
      kind: "invalid",
      reason: `Locator opaque code failed verification (${decoded.reason}).`,
    };
  }
  let text: string;
  try {
    text = utf8Decoder.decode(decoded.bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return {
      kind: "invalid",
      reason: "Locator opaque payload is not valid UTF-8.",
    };
  }
  if (kind === "feed") {
    const parsed = FeedItemId.parse(text);
    if (!parsed.ok || buildFeedLocator(parsed.value) !== locator) {
      return {
        kind: "invalid",
        reason: "Locator does not hold a canonical Feed item ID.",
      };
    }
    return { kind: "feed", feedItemId: parsed.value };
  }
  const parsed = AttachmentId.parse(text);
  if (!parsed.ok || buildAttachmentLocator(parsed.value) !== locator) {
    return {
      kind: "invalid",
      reason: "Locator does not hold a canonical Attachment ID.",
    };
  }
  return { kind: "attachment", attachmentId: parsed.value };
}

function buildSubjectFields(
  subject: ExportSubject,
): { readonly record: string } | { readonly party: string } {
  return subject.kind === "record"
    ? { record: subject.record }
    : { party: subject.party };
}

function appendAttachmentEntries(
  item: FeedItem,
  subjectFields: { readonly record: string } | { readonly party: string },
  seenIds: Set<string>,
  batchItems: IngestedItemV1[],
): RuleCheck<true> {
  for (const attachment of item.attachments) {
    const attachmentIdCheck = AttachmentId.parse(attachment.attachmentId);
    if (!attachmentIdCheck.ok) return attachmentIdCheck;
    const attachmentEntryId = `attachment-${encodeOpaqueId(attachmentIdCheck.value.value)}`;
    if (seenIds.has(attachmentEntryId)) continue;
    seenIds.add(attachmentEntryId);
    const attachmentLocator = buildAttachmentLocator(attachmentIdCheck.value);
    if (parseSourceLocator(attachmentLocator).kind !== "attachment") {
      return fail(
        "Internal invariant failed: Attachment locator did not round-trip.",
      );
    }
    batchItems.push({
      id: attachmentEntryId,
      kind: "attachment",
      channel: "portal",
      ...subjectFields,
      locator: attachmentLocator,
      occurred: item.occurred,
    });
  }
  return succeed(true);
}

function appendFeedItemEntries(
  item: FeedItem,
  subjectFields: { readonly record: string } | { readonly party: string },
  seenIds: Set<string>,
  batchItems: IngestedItemV1[],
): RuleCheck<true> {
  const feedIdCheck = FeedItemId.parse(item.feedItemId);
  if (!feedIdCheck.ok) return feedIdCheck;
  const feedEntryId = `feed-${encodeOpaqueId(feedIdCheck.value.value)}`;
  const feedLocator = buildFeedLocator(feedIdCheck.value);
  if (parseSourceLocator(feedLocator).kind !== "feed") {
    return fail("Internal invariant failed: Feed locator did not round-trip.");
  }
  if (!seenIds.has(feedEntryId)) {
    seenIds.add(feedEntryId);
    batchItems.push({
      id: feedEntryId,
      kind: "feed-item",
      channel: "portal",
      ...subjectFields,
      locator: feedLocator,
      occurred: item.occurred,
    });
  }
  return appendAttachmentEntries(item, subjectFields, seenIds, batchItems);
}

export function buildCompassBatch(input: {
  readonly source?: "compass" | "compass-capture";
  readonly items: readonly IngestedItemV1[];
  readonly window: ExportWindow;
  readonly subject: ExportSubject;
  readonly storeEpoch?: StoreEpoch;
  readonly declarations?: IngestionDeclarations;
}): RuleCheck<BatchV1> {
  const candidate = {
    version: 1,
    source: input.source ?? "compass",
    window: {
      from: input.window.effectiveSince.value,
      through: input.window.until.value,
    },
    records: input.subject.kind === "record" ? [input.subject.record] : [],
    ...(input.subject.kind === "party"
      ? { parties: [input.subject.party] }
      : {}),
    items: input.items,
    ...(input.storeEpoch === undefined
      ? {}
      : { storeEpoch: input.storeEpoch.value }),
  };

  const checked = checkBatch(
    candidate,
    input.declarations ?? feedIngestionDeclarations,
  );
  if (!checked.ok) {
    const summary = checked.findings
      .map((finding) => `${finding.position}:${finding.kind}`)
      .join(", ");
    return fail(`Built BatchV1 failed contract check: ${summary}`);
  }
  return succeed(checked.value);
}

export function buildFeedExportBatch(input: {
  readonly items: readonly FeedItem[];
  readonly window: ExportWindow;
  readonly subject: ExportSubject;
  readonly storeEpoch?: StoreEpoch;
  readonly declarations?: IngestionDeclarations;
}): RuleCheck<BatchV1> {
  const batchItems: IngestedItemV1[] = [];
  const seenIds = new Set<string>();
  const subjectFields = buildSubjectFields(input.subject);

  for (const item of input.items) {
    const added = appendFeedItemEntries(
      item,
      subjectFields,
      seenIds,
      batchItems,
    );
    if (!added.ok) return added;
  }

  return buildCompassBatch({
    items: batchItems,
    window: input.window,
    subject: input.subject,
    ...(input.storeEpoch === undefined ? {} : { storeEpoch: input.storeEpoch }),
    ...(input.declarations === undefined
      ? {}
      : { declarations: input.declarations }),
  });
}
