import type {
  IngestionDeclarations,
  OriginalOutcome,
  OriginalResolver,
} from "agent-wiki-core/ingestion";
import {
  feedIngestionDeclarations as compassIngestionDeclarations,
  parseSourceLocator,
} from "../feed/rules.ts";
import { checkArchiveText } from "../archive/ingestion-archive-blob.ts";
import type { ArchiveReadOptions } from "../archive/ingestion-archive-read.ts";
import type { IngestionArchive } from "../archive/ingestion-archive.ts";
import { buildIngestionArchive } from "../archive/ingestion-archive.ts";
import { parseMailCaptureLocator } from "../mail/locator/rules.ts";
import type { PortalAdapter } from "../portal/adapter.ts";
import { readFeedItems } from "../portal/feed.ts";
import type { FeedWindow } from "../portal/window/rules.ts";
import type {
  FeedItemId,
  PortalOrigin,
  RedactedSession,
} from "../portal/rules.ts";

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

function inspectLivePortalSetup(
  setup: SourceLocatorAdapterSetup,
): LiveSetupCheck {
  if (
    setup.portal === undefined &&
    setup.origin === undefined &&
    setup.session === undefined
  ) {
    return { kind: "offline" };
  }
  if (
    setup.portal !== undefined &&
    setup.portal !== null &&
    setup.origin !== undefined &&
    setup.origin !== null &&
    setup.session !== undefined &&
    setup.session !== null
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

async function readArchiveOriginalSafely(
  archive: IngestionArchive,
  locator: string,
  readOptions: ArchiveReadOptions,
): Promise<OriginalOutcome> {
  try {
    return await archive.readOriginal(locator, readOptions);
  } catch (error) {
    void error;
    return { status: "unavailable" };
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
        const checked = checkArchiveText(candidate);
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
  } catch (error) {
    void error;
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
      return await readArchiveOriginalSafely(archive, locator, readOptions);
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
  const offlineOutcome = await readArchiveOriginalSafely(
    options.archive,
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
        return await readArchiveOriginalSafely(archive, locator, readOptions);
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

export { readMailAttachmentBlob } from "../archive/mail-attachment-blob.ts";
export type {
  MailAttachmentBlob,
  MailAttachmentBlobRead,
  MailAttachmentBlobRefusal,
  MailAttachmentBlobRequest,
} from "../archive/mail-attachment-blob.ts";
