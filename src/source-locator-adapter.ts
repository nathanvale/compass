import type {
  IngestionDeclarations,
  OriginalOutcome,
  OriginalResolver,
} from "agent-wiki-core/ingestion";
import type { ArchivedAttachmentOutcome } from "./attachment-path.ts";
import { readArchivedAttachment } from "./attachment-path.ts";
import {
  buildAttachmentLocator,
  feedIngestionDeclarations as compassIngestionDeclarations,
  parseSourceLocator,
} from "./feed-export.ts";
import type { ArchiveReadOptions } from "./ingestion-archive-read.ts";
import type { IngestionArchive } from "./ingestion-archive.ts";
import { buildIngestionArchive } from "./ingestion-archive.ts";
import { parseMailCaptureLocator } from "./mail-locator.ts";
import type { PortalAdapter } from "./portal-adapter.ts";
import { readFeedItems } from "./portal-feed.ts";
import type { FeedWindow } from "./portal-window.ts";
import type {
  AttachmentId,
  FeedItemId,
  PortalOrigin,
  RedactedSession,
} from "./rules.ts";

export const feedIngestionDeclarations: IngestionDeclarations =
  compassIngestionDeclarations;

type BaseSourceLocatorAdapterSetup = {
  readonly outputFolder: string;
  readonly signal?: AbortSignal;
  readonly maxArchivedBytes?: number;
};

type LivePortalSetup = {
  readonly portal: PortalAdapter;
  readonly origin: PortalOrigin;
  readonly session: RedactedSession;
  readonly maxFeedPages?: number;
};

type OfflineOnlyPortalSetup = {
  readonly portal?: undefined;
  readonly origin?: undefined;
  readonly session?: undefined;
  readonly maxFeedPages?: undefined;
};

export type SourceLocatorAdapterSetup = BaseSourceLocatorAdapterSetup &
  (LivePortalSetup | OfflineOnlyPortalSetup);

type LiveSetupCheck =
  | { readonly kind: "live"; readonly live: LivePortalSetup }
  | { readonly kind: "offline" }
  | { readonly kind: "partial" };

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

function inspectLivePortalSetup(
  setup: SourceLocatorAdapterSetup,
): LiveSetupCheck {
  const hasPortal = setup.portal !== undefined;
  const hasOrigin = setup.origin !== undefined;
  const hasSession = setup.session !== undefined;
  if (!hasPortal && !hasOrigin && !hasSession) return { kind: "offline" };
  if (
    setup.portal !== undefined &&
    setup.origin !== undefined &&
    setup.session !== undefined
  ) {
    return {
      kind: "live",
      live: {
        portal: setup.portal,
        origin: setup.origin,
        session: setup.session,
        ...(setup.maxFeedPages === undefined
          ? {}
          : { maxFeedPages: setup.maxFeedPages }),
      },
    };
  }
  return { kind: "partial" };
}

function isValidMaxArchivedBytes(value: number | undefined): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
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

async function resolveLiveFeedItem(
  live: LivePortalSetup,
  feedItemId: FeedItemId,
  setupSignal: AbortSignal | undefined,
): Promise<OriginalOutcome> {
  const signal = setupSignal ?? new AbortController().signal;
  if (signal.aborted) return { status: "unavailable" };
  if (
    live.maxFeedPages !== undefined &&
    (!Number.isSafeInteger(live.maxFeedPages) || live.maxFeedPages < 0)
  ) {
    return { status: "unavailable" };
  }
  try {
    const fetched = await readFeedItems({
      portal: live.portal,
      origin: live.origin,
      session: live.session,
      window: unboundedFeedWindow,
      signal,
      targetFeedItemId: feedItemId.value,
      ...(live.maxFeedPages === undefined
        ? {}
        : { maxPages: live.maxFeedPages }),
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

async function resolveArchivedAttachmentLocator(
  setup: SourceLocatorAdapterSetup,
  attachmentId: AttachmentId,
  locator: string,
): Promise<OriginalOutcome> {
  if (buildAttachmentLocator(attachmentId) !== locator) {
    return { status: "not-found" };
  }
  try {
    const archived = await readArchivedAttachment(
      setup.outputFolder,
      attachmentId,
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
}

async function resolveMailOrCaptureOriginal(
  archive: IngestionArchive,
  locator: string,
  readOptions: ArchiveReadOptions,
): Promise<OriginalOutcome> {
  const parsed = parseMailCaptureLocator(locator);
  switch (parsed.kind) {
    case "version-unknown":
      return { status: "version-unknown" };
    case "invalid":
      return { status: "not-found" };
    case "mail":
    case "mail-attachment":
    case "capture":
      return await archive.readOriginal(locator, readOptions);
    default: {
      const unhandled: never = parsed;
      return unhandled;
    }
  }
}

async function resolveFeedOriginal(options: {
  readonly archive: IngestionArchive;
  readonly liveSetup: LiveSetupCheck;
  readonly feedItemId: FeedItemId;
  readonly locator: string;
  readonly readOptions: ArchiveReadOptions;
  readonly signal: AbortSignal | undefined;
}): Promise<OriginalOutcome> {
  const offlineOutcome = await options.archive.readOriginal(
    options.locator,
    options.readOptions,
  );
  if (offlineOutcome.status !== "not-found") return offlineOutcome;
  if (options.liveSetup.kind === "live") {
    return await resolveLiveFeedItem(
      options.liveSetup.live,
      options.feedItemId,
      options.signal,
    );
  }
  return { status: "not-found" };
}

function buildArchiveReadOptions(
  setup: SourceLocatorAdapterSetup,
): ArchiveReadOptions {
  return {
    ...(setup.signal === undefined ? {} : { signal: setup.signal }),
    ...(setup.maxArchivedBytes === undefined
      ? {}
      : { maxArchivedBytes: setup.maxArchivedBytes }),
  };
}

export function sourceLocatorAdapter(
  setup: SourceLocatorAdapterSetup,
): OriginalResolver {
  const archive = buildIngestionArchive({ outDir: setup.outputFolder });
  const liveSetup = inspectLivePortalSetup(setup);
  const readOptions = buildArchiveReadOptions(setup);

  return async (locator: string): Promise<OriginalOutcome> => {
    if (
      liveSetup.kind === "partial" ||
      setup.signal?.aborted ||
      !isValidMaxArchivedBytes(setup.maxArchivedBytes)
    ) {
      return { status: "unavailable" };
    }
    const parsedPortal = parseSourceLocator(locator);
    switch (parsedPortal.kind) {
      case "version-unknown":
        return { status: "version-unknown" };
      case "feed":
        return await resolveFeedOriginal({
          archive,
          liveSetup,
          feedItemId: parsedPortal.feedItemId,
          locator,
          readOptions,
          signal: setup.signal,
        });
      case "attachment":
        return await resolveArchivedAttachmentLocator(
          setup,
          parsedPortal.attachmentId,
          locator,
        );
      case "invalid":
        return await resolveMailOrCaptureOriginal(
          archive,
          locator,
          readOptions,
        );
      default: {
        const unhandled: never = parsedPortal;
        return unhandled;
      }
    }
  };
}
