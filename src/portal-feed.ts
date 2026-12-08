import type { PortalAdapter } from "./portal-adapter.ts";
import type { FeedWindow } from "./portal-window.ts";
import {
  checkFeedWindow,
  readFeedText,
  readWindowText,
} from "./portal-window.ts";
import type { PortalOrigin, RedactedSession, RuleCheck } from "./rules.ts";
import {
  AttachmentId,
  DownloadPath,
  FeedItemId,
  redactedSessionText,
} from "./rules.ts";

const defaultFeedPageSize = 10;
const maxFeedPages = 50;

type FeedAttachmentKind = "document" | "image" | "unknown";

type FeedAttachment = {
  readonly attachmentId: number;
  readonly locator: `compass:v1:attachment:${number}`;
  readonly name: string;
  readonly path: string;
  readonly kind: FeedAttachmentKind;
};

type FeedItem = {
  readonly feedItemId: number;
  readonly locator: `compass:v1:feed:${number}`;
  readonly title: string;
  readonly bodyText: string;
  readonly bodyHtml: string;
  readonly occurred: string;
  readonly authorName: string;
  readonly priority: "normal" | "high";
  readonly readState: "read" | "unread";
  readonly tags: readonly string[];
  readonly attachments: readonly FeedAttachment[];
};

type FeedReadOutcome =
  | {
      readonly kind: "ok";
      readonly items: readonly FeedItem[];
      readonly pagesFetched: number;
    }
  | { readonly kind: "expired" }
  | { readonly kind: "unavailable"; readonly reason: string };

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

function asRecordObject(value: unknown): object | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : null;
}

function readOwnField(value: unknown, key: string): unknown {
  const record = asRecordObject(value);
  if (record === null) return undefined;
  if (!Object.hasOwn(record, key)) return undefined;
  return Reflect.get(record, key);
}

export function readPortalRecord(
  value: unknown,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    const field = readOwnField(value, key);
    if (field !== undefined) return field;
  }
  return undefined;
}

export function readPortalText(
  raw: unknown,
  keys: readonly string[],
): RuleCheck<string> {
  const value = readPortalRecord(raw, keys);
  if (value === undefined || value === null) return { ok: true, value: "" };
  if (typeof value !== "string")
    return { ok: false, reason: `Expected text for ${keys[0] ?? "field"}.` };
  return { ok: true, value };
}

function parseAttachmentKind(raw: unknown): FeedAttachmentKind {
  const typeValue = readPortalRecord(raw, ["type", "Type"]);
  const kindValue = readPortalRecord(raw, ["kind", "Kind"]);
  const mimeValue = readPortalRecord(raw, ["mimeType", "MimeType"]);
  const isImageValue = readPortalRecord(raw, ["isImage", "IsImage"]);
  const previewValue = readPortalRecord(raw, ["previewUrl", "PreviewUrl"]);
  if (typeValue === 2 || kindValue === "document") return "document";
  const isImageMime =
    typeof mimeValue === "string" &&
    mimeValue.toLowerCase().startsWith("image/");
  const hasPreview =
    typeof previewValue === "string" && previewValue.trim().length > 0;
  if (
    typeValue === 1 ||
    kindValue === "image" ||
    isImageValue === true ||
    isImageMime ||
    hasPreview
  )
    return "image";
  return "unknown";
}

function parseAttachment(raw: unknown): RuleCheck<FeedAttachment> {
  const idResult = AttachmentId.parse(
    readPortalRecord(raw, [
      "attachmentId",
      "id",
      "Id",
      "fileAssetId",
      "FileAssetId",
    ]),
  );
  if (!idResult.ok) return idResult;
  const pathResult = DownloadPath.parse(
    readPortalRecord(raw, ["path", "Path", "url", "Url", "downloadPath"]),
  );
  if (!pathResult.ok) return pathResult;
  const nameResult = readPortalText(raw, [
    "name",
    "Name",
    "fileName",
    "FileName",
  ]);
  if (!nameResult.ok) return nameResult;
  return succeed({
    attachmentId: idResult.value.value,
    locator: `compass:v1:attachment:${idResult.value.value}`,
    name: nameResult.value,
    path: pathResult.value.value,
    kind: parseAttachmentKind(raw),
  });
}

function parseTags(raw: unknown): readonly string[] {
  const field = readPortalRecord(raw, ["tags", "Tags"]);
  if (!Array.isArray(field)) return [];
  const tags: string[] = [];
  for (const entry of field) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      tags.push(entry.trim());
    } else if (asRecordObject(entry) !== null) {
      const label = readPortalRecord(entry, ["name", "Name", "label", "Label"]);
      if (typeof label === "string" && label.trim().length > 0) {
        tags.push(label.trim());
      }
    }
  }
  return tags;
}

function parseAttachments(raw: unknown): RuleCheck<readonly FeedAttachment[]> {
  const field = readPortalRecord(raw, ["attachments", "Attachments"]);
  if (field === undefined || field === null) return succeed([]);
  if (!Array.isArray(field))
    return fail("Feed item attachments must be an array.");
  const parsed: FeedAttachment[] = [];
  for (const entry of field) {
    const item = parseAttachment(entry);
    if (!item.ok) return item;
    parsed.push(item.value);
  }
  return succeed(parsed);
}

function parseFeedPriority(raw: unknown): "normal" | "high" {
  const value = readPortalRecord(raw, [
    "isPriority",
    "IsPriority",
    "priority",
    "Priority",
  ]);
  return value === true || value === "high" || value === 1 ? "high" : "normal";
}

function parseFeedReadState(raw: unknown): "read" | "unread" {
  const readState = readPortalRecord(raw, ["readState", "ReadState"]);
  if (readState === "read") return "read";
  const isRead = readPortalRecord(raw, ["isRead", "IsRead"]);
  return isRead === true ? "read" : "unread";
}

function parseFeedItem(
  raw: unknown,
): RuleCheck<{ readonly item: FeedItem; readonly occurredMs: number }> {
  const idResult = FeedItemId.parse(
    readPortalRecord(raw, ["feedItemId", "id", "Id", "NewsItemId"]),
  );
  if (!idResult.ok) return idResult;
  const titleResult = readPortalText(raw, ["title", "Title"]);
  if (!titleResult.ok) return titleResult;
  const htmlResult = readPortalText(raw, [
    "itemContent",
    "ItemContent",
    "content",
    "Content",
    "bodyHtml",
    "BodyHtml",
  ]);
  if (!htmlResult.ok) return htmlResult;
  const authorResult = readPortalText(raw, [
    "createdUserName",
    "CreatedUserName",
    "authorName",
    "AuthorName",
    "userName",
    "UserName",
  ]);
  if (!authorResult.ok) return authorResult;
  const occurredResult = readWindowText(
    readPortalRecord(raw, [
      "createdTimestamp",
      "CreatedTimestamp",
      "start",
      "Start",
      "occurred",
    ]),
    "Feed item timestamp",
  );
  if (!occurredResult.ok) return occurredResult;
  const attachmentsResult = parseAttachments(raw);
  if (!attachmentsResult.ok) return attachmentsResult;

  return succeed({
    occurredMs: occurredResult.value.epochMs,
    item: {
      feedItemId: idResult.value.value,
      locator: `compass:v1:feed:${idResult.value.value}`,
      title: titleResult.value,
      bodyText: readFeedText(htmlResult.value),
      bodyHtml: htmlResult.value,
      occurred: occurredResult.value.iso,
      authorName: authorResult.value,
      priority: parseFeedPriority(raw),
      readState: parseFeedReadState(raw),
      tags: parseTags(raw),
      attachments: attachmentsResult.value,
    },
  });
}

function extractPortalList(body: unknown): RuleCheck<{
  readonly items: readonly unknown[];
  readonly total: number | null;
}> {
  if (Array.isArray(body)) return succeed({ items: body, total: null });
  const wrappedD = readOwnField(body, "d");
  if (Array.isArray(wrappedD)) return succeed({ items: wrappedD, total: null });
  const container = asRecordObject(wrappedD) ?? body;
  const data = readOwnField(container, "data");
  if (!Array.isArray(data))
    return fail("Portal response did not contain a list of items.");
  const rawTotal = readOwnField(container, "total");
  const total =
    typeof rawTotal === "number" &&
    Number.isSafeInteger(rawTotal) &&
    rawTotal >= 0
      ? rawTotal
      : null;
  return succeed({ items: data, total });
}

type FeedPageStep =
  | {
      readonly ok: true;
      readonly addedOnPage: number;
      readonly passedSince: boolean;
    }
  | { readonly ok: false; readonly reason: string };

function collectFeedPage(
  rawItems: readonly unknown[],
  seenIds: Set<number>,
  matched: FeedItem[],
  limit: number,
  window: FeedWindow,
): FeedPageStep {
  let addedOnPage = 0;
  let passedSince = false;
  for (const rawItem of rawItems) {
    const parsed = parseFeedItem(rawItem);
    if (!parsed.ok) return parsed;
    if (seenIds.has(parsed.value.item.feedItemId)) continue;
    seenIds.add(parsed.value.item.feedItemId);
    addedOnPage += 1;
    if (
      window.sinceMs !== null &&
      parsed.value.item.priority === "normal" &&
      parsed.value.occurredMs < window.sinceMs
    ) {
      passedSince = true;
    }
    if (checkFeedWindow(parsed.value.occurredMs, window)) {
      matched.push(parsed.value.item);
      if (matched.length >= limit) break;
    }
  }
  return { ok: true, addedOnPage, passedSince };
}

type PortalListOutcome =
  | {
      readonly kind: "list";
      readonly items: readonly unknown[];
      readonly total: number | null;
    }
  | { readonly kind: "expired" }
  | { readonly kind: "unavailable"; readonly reason: string };

export async function readPortalFeed(request: {
  readonly portal: PortalAdapter;
  readonly origin: PortalOrigin;
  readonly path: string;
  readonly session: RedactedSession;
  readonly body: unknown;
  readonly signal: AbortSignal;
}): Promise<PortalListOutcome> {
  if (request.signal.aborted) {
    return {
      kind: "unavailable",
      reason: redactedSessionText(
        "Portal request was cancelled before completion.",
        request.session,
      ),
    };
  }
  const response = await request.portal.requestJson({
    origin: request.origin,
    path: request.path,
    session: request.session,
    body: request.body,
    signal: request.signal,
  });
  if (response.kind !== "ok") return response;
  const extracted = extractPortalList(response.body);
  if (!extracted.ok) {
    return {
      kind: "unavailable",
      reason: redactedSessionText(extracted.reason, request.session),
    };
  }
  return {
    kind: "list",
    items: extracted.value.items,
    total: extracted.value.total,
  };
}

export async function readFeedItems(request: {
  readonly portal: PortalAdapter;
  readonly origin: PortalOrigin;
  readonly session: RedactedSession;
  readonly limit: number;
  readonly window: FeedWindow;
  readonly signal: AbortSignal;
}): Promise<FeedReadOutcome> {
  const matched: FeedItem[] = [];
  const seenIds = new Set<number>();
  let start = 0;
  let pagesFetched = 0;

  while (pagesFetched < maxFeedPages && matched.length < request.limit) {
    const listed = await readPortalFeed({
      portal: request.portal,
      origin: request.origin,
      path: "/Services/Feed.svc/GetFeedItems",
      session: request.session,
      body: { start, limit: defaultFeedPageSize },
      signal: request.signal,
    });
    if (listed.kind !== "list") return listed;
    pagesFetched += 1;
    const step = collectFeedPage(
      listed.items,
      seenIds,
      matched,
      request.limit,
      request.window,
    );
    if (!step.ok) {
      return {
        kind: "unavailable",
        reason: redactedSessionText(step.reason, request.session),
      };
    }
    start += listed.items.length;
    const reachedTotal = listed.total !== null && start >= listed.total;
    if (
      listed.items.length === 0 ||
      step.passedSince ||
      step.addedOnPage === 0 ||
      reachedTotal
    )
      break;
  }

  return {
    kind: "ok",
    items: matched.slice(0, request.limit),
    pagesFetched,
  };
}
