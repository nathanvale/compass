import type { MailMessage } from "./mail-attachment.ts";
import type { MailMessageId } from "./mail-config.ts";
import { PortalStubId } from "./mail-config.ts";
import { FeedItemId } from "./rules.ts";

const secretQueryParamNames = new Set(["accesstoken", "userid", "token"]);
const webAddressPattern = /https?:\/\/[^\s"'<>]+/gi;
const querySecretFallbackPattern =
  /([?&])(?:accessToken|userId)=[^&#\s"'<>]*/gi;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PortalDownloadStubInput = {
  readonly stubId: PortalStubId;
  readonly downloadUuid: string;
  readonly name: string;
  readonly parentMailLocator: string;
  readonly mailMessageId: MailMessageId;
  readonly occurred: string;
};

function decodeHtmlEntities(input: string): string {
  return input
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&");
}

function stripSingleWebAddress(rawAddress: string): string {
  const decoded = decodeHtmlEntities(rawAddress);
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

function htmlToPlainText(html: string): string {
  const withoutBlocks = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  const withoutTags = withoutBlocks.replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, " ").trim();
}

export function readMailBodyText(message: MailMessage): string {
  const strippedText = redactedMailText(message.bodyText).trim();
  if (strippedText.length > 0) return strippedText;
  return htmlToPlainText(redactedMailText(message.bodyHtml));
}

export function readMailAddresses(message: MailMessage): readonly string[] {
  const combined = `${message.bodyHtml}\n${message.bodyText}`;
  const matches = combined.match(webAddressPattern) ?? [];
  return matches.map((entry) => decodeHtmlEntities(entry));
}

function readFeedItemIdFromAddress(raw: string): FeedItemId | null {
  if (!raw.toLowerCase().includes("accessnewsitem.aspx")) return null;
  try {
    const parsed = new URL(raw);
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key.toLowerCase() !== "newsitemid") continue;
      const checked = FeedItemId.parse(value);
      if (checked.ok) return checked.value;
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  return null;
}

export function readFeedItemId(
  addresses: readonly string[],
): FeedItemId | null {
  for (const raw of addresses) {
    const matched = readFeedItemIdFromAddress(raw);
    if (matched !== null) return matched;
  }
  return null;
}

function parsePortalDownloadAddress(
  raw: string,
  parentMailLocator: string,
  mailMessageId: MailMessageId,
  occurred: string,
): PortalDownloadStubInput | null {
  if (
    !raw.toLowerCase().includes("/services/filedownload/emailattachmenthandler")
  ) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    const rawUuid =
      parsed.searchParams.get("file") ?? parsed.searchParams.get("uuid");
    if (rawUuid === null) return null;
    const trimmedUuid = rawUuid.trim().toLowerCase();
    if (!uuidPattern.test(trimmedUuid)) return null;
    const rawName =
      parsed.searchParams.get("fileName") ??
      parsed.searchParams.get("filename") ??
      parsed.searchParams.get("name") ??
      "attachment";
    const stubIdCheck = PortalStubId.parse(`download-${trimmedUuid}`);
    if (!stubIdCheck.ok) return null;
    return {
      stubId: stubIdCheck.value,
      downloadUuid: trimmedUuid,
      name: rawName.trim().length > 0 ? rawName.trim() : "attachment",
      parentMailLocator,
      mailMessageId,
      occurred,
    };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return null;
  }
}

export function readPortalDownloads(
  addresses: readonly string[],
  parentMailLocator: string,
  mailMessageId: MailMessageId,
  occurred: string,
): readonly PortalDownloadStubInput[] {
  const seen = new Set<string>();
  const results: PortalDownloadStubInput[] = [];
  for (const raw of addresses) {
    const entry = parsePortalDownloadAddress(
      raw,
      parentMailLocator,
      mailMessageId,
      occurred,
    );
    if (entry === null || seen.has(entry.downloadUuid)) continue;
    seen.add(entry.downloadUuid);
    results.push(entry);
  }
  return results;
}
