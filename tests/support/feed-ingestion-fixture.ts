import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ConnectorConformanceSubject,
  ReadIdentityOutcome,
} from "agent-wiki-core/connector-kit";
import type { OriginalResolver } from "agent-wiki-core/ingestion";
import { attachmentAdapter } from "../../src/portal/attachment-adapter.ts";
import { buildCli } from "../../src/commands.ts";
import {
  ExportWindow,
  StoreEpoch,
  buildFeedExportBatch,
  feedIngestionDeclarations,
  parseExportSubject,
  parseSourceLocator,
} from "../../src/feed/rules.ts";
import { portalAdapter } from "../../src/portal/adapter.ts";
import type { FeedAttachment, FeedItem } from "../../src/portal/rules.ts";
import { PortalOrigin, RedactedSession } from "../../src/portal/rules.ts";
import { portalSessionProbe } from "../../src/portal/session-probe.ts";
import {
  exampleOrigin,
  runEnvelope,
  startLoopbackPortal,
  syntheticCookie,
  writeSecureConfig,
} from "./session-fixture.ts";

export type CompassRecordFixture =
  | { readonly kind: "feed"; readonly item: FeedItem }
  | {
      readonly kind: "attachment";
      readonly feedItemId: number;
      readonly occurred: string;
      readonly attachment: FeedAttachment;
    };

const validPartyKey = `pk1_${"a".repeat(64)}`;
const browserConfig = {
  kind: "browser-cookie-only",
  portalOrigin: exampleOrigin,
} as const;

export const rawBinaryPdfBytes = Uint8Array.from([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xff, 0xfe, 0x80,
  0x00, 0x62, 0x69, 0x6e, 0x61, 0x72, 0x79, 0x0a,
]);

export const expectedPdfSha256 = createHash("sha256")
  .update(rawBinaryPdfBytes)
  .digest("hex");

export const sharedLongPrefix = "shared-school-newsletter-prefix-".repeat(6);

export function parseFixtureOrigin(): PortalOrigin {
  const parsed = PortalOrigin.parse(exampleOrigin);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

export function parseFixtureSession(): RedactedSession {
  const parsed = RedactedSession.parse(syntheticCookie);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

export function makeFeedItem(overrides: {
  readonly feedItemId: number;
  readonly title: string;
  readonly bodyText: string;
  readonly occurred?: string;
  readonly authorName?: string;
  readonly attachments?: readonly FeedAttachment[];
}): FeedItem {
  return {
    feedItemId: overrides.feedItemId,
    locator: `compass:v1:feed:${overrides.feedItemId}`,
    title: overrides.title,
    bodyText: overrides.bodyText,
    bodyHtml: `<p>${overrides.bodyText}</p>`,
    occurred: overrides.occurred ?? "2026-12-10T09:00:00Z",
    authorName: overrides.authorName ?? "School Office",
    priority: "normal",
    readState: "unread",
    tags: [],
    attachments: overrides.attachments ?? [],
  };
}

export function makeAttachment(overrides: {
  readonly attachmentId: number;
  readonly name: string;
  readonly path?: string;
}): FeedAttachment {
  return {
    attachmentId: overrides.attachmentId,
    locator: `compass:v1:attachment:${overrides.attachmentId}`,
    name: overrides.name,
    path:
      overrides.path ??
      `/Services/FileDownload/FileRequestHandler?file=${String(overrides.attachmentId)}`,
    kind: "document",
  };
}

function buildSingleBatchWindow(): ExportWindow {
  const parsed = ExportWindow.parse({
    since: "2026-12-10T00:00:00Z",
    until: "2026-12-12T00:00:00Z",
    lookbackDays: 0,
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

export function makeCompassLocator(record: CompassRecordFixture): string {
  const subject = parseExportSubject({ record: "child-1" });
  if (!subject.ok) throw new Error(subject.reason);
  const item =
    record.kind === "feed"
      ? record.item
      : makeFeedItem({
          feedItemId: record.feedItemId,
          title: "Attachment notice",
          bodyText: "Attachment body",
          occurred: record.occurred,
          attachments: [record.attachment],
        });
  const built = buildFeedExportBatch({
    items: [item],
    window: buildSingleBatchWindow(),
    subject: subject.value,
  });
  if (!built.ok) throw new Error(built.reason);
  const expectedKind = record.kind === "feed" ? "feed-item" : "attachment";
  const entry = built.value.items.find((row) => row.kind === expectedKind);
  if (entry === undefined) throw new Error(`Missing ${expectedKind} entry.`);
  return entry.locator;
}

function readCompassIdentity(locator: string): ReadIdentityOutcome {
  const parsed = parseSourceLocator(locator);
  switch (parsed.kind) {
    case "feed":
      return {
        status: "ok",
        identity: `feed:${String(parsed.feedItemId.value)}`,
      };
    case "attachment":
      return {
        status: "ok",
        identity: `attachment:${String(parsed.attachmentId.value)}`,
      };
    case "version-unknown":
      return { status: "version-unknown" };
    case "invalid":
      return { status: "malformed" };
    default: {
      const unhandled: never = parsed;
      return unhandled;
    }
  }
}

function compassIdentityOf(record: CompassRecordFixture): string {
  return record.kind === "feed"
    ? `feed:${String(record.item.feedItemId)}`
    : `attachment:${String(record.attachment.attachmentId)}`;
}

export const attachment501 = makeAttachment({
  attachmentId: 501,
  name: "permission-slip.pdf",
});

const attachmentContact = makeAttachment({
  attachmentId: 61498765432,
  name: "alice.parent@school.example-+61412345678.pdf",
});

export const feed101 = makeFeedItem({
  feedItemId: 101,
  title: "Term 4 swimming carnival",
  bodyText: "Bring swimmers and hat to the pool by 08:30.",
  attachments: [attachment501],
});

const feedContact = makeFeedItem({
  feedItemId: 61412345678,
  title: "Contact parent@school.example or +61 412 345 678",
  bodyText: "Reply to office@school.example or call 0412 345 678.",
  authorName: "parent@school.example",
  attachments: [attachmentContact],
});

const unionFirstRead: readonly [
  CompassRecordFixture,
  ...CompassRecordFixture[],
] = [
  { kind: "feed", item: feed101 },
  {
    kind: "attachment",
    feedItemId: 101,
    occurred: feed101.occurred,
    attachment: attachment501,
  },
  { kind: "feed", item: feedContact },
  {
    kind: "attachment",
    feedItemId: 61412345678,
    occurred: feedContact.occurred,
    attachment: attachmentContact,
  },
];

const unionReorderedRead: readonly [
  CompassRecordFixture,
  ...CompassRecordFixture[],
] = [
  {
    kind: "attachment",
    feedItemId: 61412345678,
    occurred: "2026-12-11T10:00:00Z",
    attachment: makeAttachment({
      attachmentId: 61498765432,
      name: "renamed-form.pdf",
      path: "/Services/FileDownload/FileRequestHandler?file=61498765432&v=2",
    }),
  },
  {
    kind: "feed",
    item: makeFeedItem({
      feedItemId: 101,
      title: "Term 4 swimming carnival (updated)",
      bodyText: "Updated start time 09:00.",
      occurred: "2026-12-10T09:15:00Z",
      attachments: [attachment501],
    }),
  },
  {
    kind: "feed",
    item: makeFeedItem({
      feedItemId: 61412345678,
      title: "Updated contact notice",
      bodyText: "Updated contact details.",
      occurred: "2026-12-10T11:00:00Z",
    }),
  },
  {
    kind: "attachment",
    feedItemId: 101,
    occurred: "2026-12-10T09:15:00Z",
    attachment: makeAttachment({
      attachmentId: 501,
      name: "permission-slip-v2.pdf",
    }),
  },
];

const pinnedRecordedLocators = [
  { version: 1, locator: "compass:feed/v1.bgeydc", identity: "feed:101" },
  {
    version: 1,
    locator: "compass:attachment/v1.bguydc",
    identity: "attachment:501",
  },
  {
    version: 1,
    locator: "compass:feed/v1.bgyytimjsgm2dknrxha",
    identity: "feed:61412345678",
  },
  {
    version: 1,
    locator: "compass:attachment/v1.bgyytiojyg43dknbtgi",
    identity: "attachment:61498765432",
  },
] as const;

export async function exportFixtureArchive(
  root: string,
  servers: Array<ReturnType<typeof Bun.serve>>,
): Promise<{
  readonly outDir: string;
  readonly recordBatch: unknown;
  readonly partyBatch: unknown;
  readonly exportCauseCode: string;
}> {
  const configDir = writeSecureConfig(root, browserConfig);
  const stateDir = join(root, "state");
  const outDir = join(root, "archive");
  const batchOut = join(root, "batch-record.json");
  const session = parseFixtureSession();
  const loopbackFetch = startLoopbackPortal(servers, (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/Services/Feed.svc/GetFeedItems") {
      return Response.json({
        d: {
          total: 2,
          data: [
            {
              id: 101,
              title: feed101.title,
              itemContent: feed101.bodyHtml,
              createdTimestamp: feed101.occurred,
              createdUserName: feed101.authorName,
              attachments: [
                {
                  attachmentId: 501,
                  name: attachment501.name,
                  path: attachment501.path,
                  type: 2,
                },
              ],
            },
            {
              id: 61412345678,
              title: feedContact.title,
              itemContent: feedContact.bodyHtml,
              createdTimestamp: feedContact.occurred,
              createdUserName: feedContact.authorName,
              attachments: [
                {
                  attachmentId: 61498765432,
                  name: attachmentContact.name,
                  path: attachmentContact.path,
                  type: 2,
                },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname === "/Services/FileDownload/FileRequestHandler") {
      return new Response(rawBinaryPdfBytes, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  const cli = buildCli({
    configFolder: { ok: true, value: configDir },
    stateFolder: { ok: true, value: stateDir },
    sessionAdapter: {
      read: () => Promise.resolve(session),
      write: () => Promise.resolve(true),
    },
    probeSession: portalSessionProbe(loopbackFetch),
    portal: portalAdapter({
      fetchFn: loopbackFetch,
      timeoutMilliseconds: 5_000,
    }),
    attachments: attachmentAdapter({
      fetchFn: loopbackFetch,
      timeoutMilliseconds: 5_000,
    }),
  });

  const result = await runEnvelope(cli, [
    "feed",
    "export",
    "--since",
    "2026-12-10T00:00:00Z",
    "--until",
    "2026-12-11T00:00:00Z",
    "--record",
    "child-1",
    "--store-epoch",
    "2",
    "--out-dir",
    outDir,
    "--batch-out",
    batchOut,
    "--json",
  ]);

  const partySubject = parseExportSubject({ party: validPartyKey });
  const epoch = StoreEpoch.parse(2);
  if (!partySubject.ok || !epoch.ok) throw new Error("Invalid party fixture.");
  const partyBuilt = buildFeedExportBatch({
    items: [feed101, feedContact],
    window: buildSingleBatchWindow(),
    subject: partySubject.value,
    storeEpoch: epoch.value,
  });
  if (!partyBuilt.ok) throw new Error(partyBuilt.reason);

  return {
    outDir,
    recordBatch: JSON.parse(readFileSync(batchOut, "utf8")),
    partyBatch: partyBuilt.value,
    exportCauseCode: result.causeCode,
  };
}

export function buildConformanceSubject(options: {
  readonly sampleBatches: readonly [unknown, ...unknown[]];
  readonly live: OriginalResolver;
  readonly unreachable: OriginalResolver;
  readonly existingLocator: string;
  readonly expectedText: string;
  readonly deletedLocator: string;
  readonly unknownVersionLocator: string;
  readonly identityOriginal?: CompassRecordFixture;
  readonly identityEdited?: CompassRecordFixture;
  readonly longPrefixFirst?: CompassRecordFixture;
  readonly longPrefixSecond?: CompassRecordFixture;
}): ConnectorConformanceSubject<CompassRecordFixture> {
  return {
    source: "compass",
    declarations: feedIngestionDeclarations,
    summaryCounted: "counted",
    identityFixture: {
      kind: "source-id",
      sameIdentityEditedContent: {
        original: options.identityOriginal ?? { kind: "feed", item: feed101 },
        edited: options.identityEdited ?? {
          kind: "feed",
          item: makeFeedItem({
            feedItemId: 101,
            title: "Edited swimming carnival",
            bodyText: "Edited body content.",
          }),
        },
      },
    },
    makeLocator: makeCompassLocator,
    readIdentity: readCompassIdentity,
    identityOf: compassIdentityOf,
    sourceReads: {
      first: unionFirstRead,
      reorderedMoved: unionReorderedRead,
    },
    longPrefixRecords: {
      first: options.longPrefixFirst ?? {
        kind: "feed",
        item: makeFeedItem({
          feedItemId: 100000000000001,
          title: `${sharedLongPrefix}A`,
          bodyText: `${sharedLongPrefix}body-A`,
        }),
      },
      second: options.longPrefixSecond ?? {
        kind: "feed",
        item: makeFeedItem({
          feedItemId: 100000000000002,
          title: `${sharedLongPrefix}B`,
          bodyText: `${sharedLongPrefix}body-B`,
        }),
      },
    },
    recordedLocators: pinnedRecordedLocators,
    sampleBatches: options.sampleBatches,
    resolver: {
      live: options.live,
      unreachable: options.unreachable,
      existingLocator: options.existingLocator,
      expectedText: options.expectedText,
      deletedLocator: options.deletedLocator,
      unknownVersionLocator: options.unknownVersionLocator,
    },
  };
}
