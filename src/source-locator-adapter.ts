import type {
  OriginalOutcome,
  OriginalResolver,
} from "agent-wiki-core/ingestion";
import type { ArchivedAttachmentOutcome } from "./attachment-path.ts";
import { readArchivedAttachment } from "./attachment-path.ts";
import { buildAttachmentLocator, parseSourceLocator } from "./feed-export.ts";
import type { PortalAdapter } from "./portal-adapter.ts";
import { readFeedItems } from "./portal-feed.ts";
import type { FeedWindow } from "./portal-window.ts";
import type { FeedItemId, PortalOrigin, RedactedSession } from "./rules.ts";

export type SourceLocatorAdapterSetup = {
  readonly portal: PortalAdapter;
  readonly origin: PortalOrigin;
  readonly session: RedactedSession;
  readonly outputFolder: string;
  readonly signal?: AbortSignal;
  readonly maxFeedPages?: number;
  readonly maxArchivedBytes?: number;
};

const unboundedFeedWindow: FeedWindow = {
  since: null,
  sinceMs: null,
  until: null,
  untilMs: null,
};

const loneSurrogatePattern =
  /(?:^|[^\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?:$|[^\udc00-\udfff])/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

function verifiedUtf8Text(raw: string): string | null {
  if (raw.length === 0 || loneSurrogatePattern.test(raw)) return null;
  try {
    return utf8Decoder.decode(utf8Encoder.encode(raw));
  } catch {
    return null;
  }
}

function mapArchivedOutcome(
  outcome: ArchivedAttachmentOutcome,
): OriginalOutcome {
  switch (outcome.kind) {
    case "found": {
      const checked = verifiedUtf8Text(outcome.text);
      return checked === null
        ? { status: "unavailable" }
        : { status: "found", text: checked };
    }
    case "not-found":
      return { status: "not-found" };
    case "unavailable":
      return { status: "unavailable" };
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

async function resolveFeedItem(
  setup: SourceLocatorAdapterSetup,
  feedItemId: FeedItemId,
): Promise<OriginalOutcome> {
  const signal = setup.signal ?? new AbortController().signal;
  if (signal.aborted) return { status: "unavailable" };
  if (
    setup.maxFeedPages !== undefined &&
    (!Number.isSafeInteger(setup.maxFeedPages) || setup.maxFeedPages < 0)
  ) {
    return { status: "unavailable" };
  }
  try {
    const fetched = await readFeedItems({
      portal: setup.portal,
      origin: setup.origin,
      session: setup.session,
      window: unboundedFeedWindow,
      signal,
      targetFeedItemId: feedItemId.value,
      ...(setup.maxFeedPages === undefined
        ? {}
        : { maxPages: setup.maxFeedPages }),
    });
    if (signal.aborted) return { status: "unavailable" };
    switch (fetched.kind) {
      case "ok": {
        const matched = fetched.items.find(
          (item) => item.feedItemId === feedItemId.value,
        );
        if (matched === undefined) return { status: "not-found" };
        const candidate =
          matched.bodyText.length > 0 ? matched.bodyText : matched.title;
        const checked = verifiedUtf8Text(candidate);
        return checked === null
          ? { status: "unavailable" }
          : { status: "found", text: checked };
      }
      case "challenged":
      case "expired":
      case "truncated":
      case "unavailable":
        return { status: "unavailable" };
      default: {
        const unhandled: never = fetched;
        return unhandled;
      }
    }
  } catch {
    return { status: "unavailable" };
  }
}

export function sourceLocatorAdapter(
  setup: SourceLocatorAdapterSetup,
): OriginalResolver {
  return async (locator: string): Promise<OriginalOutcome> => {
    const parsed = parseSourceLocator(locator);
    switch (parsed.kind) {
      case "version-unknown":
        return { status: "version-unknown" };
      case "invalid":
        return { status: "not-found" };
      case "feed":
        return await resolveFeedItem(setup, parsed.feedItemId);
      case "attachment":
        if (buildAttachmentLocator(parsed.attachmentId) !== locator) {
          return { status: "not-found" };
        }
        try {
          const archived = await readArchivedAttachment(
            setup.outputFolder,
            parsed.attachmentId,
            {
              ...(setup.maxArchivedBytes === undefined
                ? {}
                : { maxBytes: setup.maxArchivedBytes }),
              ...(setup.signal === undefined ? {} : { signal: setup.signal }),
            },
          );
          if (setup.signal?.aborted) return { status: "unavailable" };
          return mapArchivedOutcome(archived);
        } catch {
          return { status: "unavailable" };
        }
      default: {
        const unhandled: never = parsed;
        return unhandled;
      }
    }
  };
}
