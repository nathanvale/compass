import type { RuleCheck } from "../rules.ts";

const isoTimestampPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const excerptLimit = 120;

const htmlNamedEntities: ReadonlyMap<string, string> = new Map([
  ["nbsp", " "],
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["ndash", "-"],
  ["mdash", "-"],
  ["hellip", "..."],
]);

export type FeedWindow = {
  readonly since: string | null;
  readonly sinceMs: number | null;
  readonly until: string | null;
  readonly untilMs: number | null;
};

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

function isSafeCodePoint(codePoint: number): boolean {
  return (
    Number.isInteger(codePoint) &&
    codePoint > 0 &&
    codePoint <= 0x10ffff &&
    (codePoint < 0xd800 || codePoint > 0xdfff)
  );
}

function decodeHtmlEntity(entity: string): string {
  const lower = entity.toLowerCase();
  const named = htmlNamedEntities.get(lower);
  if (named !== undefined) return named;
  const hexMatch = /^#x([0-9a-f]+)$/.exec(lower);
  if (hexMatch !== null) {
    const codePoint = Number.parseInt(hexMatch[1] ?? "", 16);
    if (isSafeCodePoint(codePoint)) return String.fromCodePoint(codePoint);
  }
  const decMatch = /^#([0-9]+)$/.exec(lower);
  if (decMatch !== null) {
    const codePoint = Number.parseInt(decMatch[1] ?? "", 10);
    if (isSafeCodePoint(codePoint)) return String.fromCodePoint(codePoint);
  }
  return `&${entity};`;
}

function stripHtmlTags(input: string): string {
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    const open = input.indexOf("<", cursor);
    if (open === -1) {
      parts.push(input.slice(cursor));
      break;
    }
    const close = input.indexOf(">", open + 1);
    if (close === -1) {
      parts.push(input.slice(cursor));
      break;
    }
    if (open > cursor) parts.push(input.slice(cursor, open));
    cursor = close + 1;
  }
  return parts.join("");
}

export function readFeedText(html: string): string {
  const withoutHidden = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  const withBreaks = withoutHidden
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, "\n");
  const withoutTags = stripHtmlTags(withBreaks);
  const decoded = withoutTags.replace(
    /&([a-zA-Z0-9#]+);/g,
    (_match, entity: string) => decodeHtmlEntity(entity),
  );
  const lines = decoded
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line) => line.length > 0);
  return lines.join("\n");
}

export function formatPortalText(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= excerptLimit) return singleLine;
  return `${singleLine.slice(0, excerptLimit - 3).trimEnd()}...`;
}

function isValidOffset(offset: string): boolean {
  if (offset === "Z") return true;
  const hours = Number(offset.slice(1, 3));
  const minutes = Number(offset.slice(4, 6));
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  )
    return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function readWindowText(
  raw: unknown,
  label: string,
): RuleCheck<{ readonly iso: string; readonly epochMs: number }> {
  if (typeof raw !== "string")
    return fail(`${label} must be an ISO-8601 timestamp with offset or Z.`);
  const trimmed = raw.trim();
  const match = isoTimestampPattern.exec(trimmed);
  if (match === null)
    return fail(
      `${label} must be an ISO-8601 instant with offset or Z (for example 2026-12-01T00:00:00Z).`,
    );
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offset = match[7] ?? "";
  if (
    !isValidCalendarDate(year, month, day, hour, minute, second) ||
    !isValidOffset(offset)
  )
    return fail(`${label} is not a valid calendar ISO-8601 timestamp.`);
  const epochMs = Date.parse(trimmed);
  if (!Number.isFinite(epochMs))
    return fail(`${label} could not be parsed as an ISO-8601 timestamp.`);
  return succeed({ iso: trimmed, epochMs });
}

export function readFeedWindow(
  sinceRaw: string | undefined,
  untilRaw: string | undefined,
): RuleCheck<FeedWindow> {
  let since: string | null = null;
  let sinceMs: number | null = null;
  let until: string | null = null;
  let untilMs: number | null = null;

  if (sinceRaw !== undefined) {
    const parsed = readWindowText(sinceRaw, "--since");
    if (!parsed.ok) return parsed;
    since = parsed.value.iso;
    sinceMs = parsed.value.epochMs;
  }
  if (untilRaw !== undefined) {
    const parsed = readWindowText(untilRaw, "--until");
    if (!parsed.ok) return parsed;
    until = parsed.value.iso;
    untilMs = parsed.value.epochMs;
  }
  if (sinceMs !== null && untilMs !== null && sinceMs >= untilMs) {
    return fail(
      "Window start (--since) must be strictly earlier than window end (--until).",
    );
  }
  return succeed({ since, sinceMs, until, untilMs });
}

export function checkFeedWindow(
  occurredMs: number,
  window: FeedWindow,
): boolean {
  if (window.sinceMs !== null && occurredMs < window.sinceMs) return false;
  if (window.untilMs !== null && occurredMs >= window.untilMs) return false;
  return true;
}
