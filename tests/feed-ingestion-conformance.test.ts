import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { connectorConformance } from "agent-wiki-core/connector-kit";
import { portalAdapter } from "../src/portal-adapter.ts";
import { sourceLocatorAdapter } from "../src/source-locator-adapter.ts";
import {
  attachment501,
  buildConformanceSubject,
  expectedPdfSha256,
  exportFixtureArchive,
  feed101,
  makeAttachment,
  makeCompassLocator,
  makeFeedItem,
  parseFixtureOrigin,
  parseFixtureSession,
  rawBinaryPdfBytes,
  sharedLongPrefix,
} from "./support/feed-ingestion-fixture.ts";
import { startLoopbackPortal } from "./support/session-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];
const lockedPaths: Array<{ readonly path: string; readonly mode: number }> = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.stop(true);
  }
  while (lockedPaths.length > 0) {
    const entry = lockedPaths.pop();
    if (entry !== undefined) {
      try {
        chmodSync(entry.path, entry.mode);
      } catch {
        void 0;
      }
    }
  }
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function createTempFolder(suffix: string): string {
  const folder = testFolder(`compass-15-${suffix}-`);
  tempFolders.push(folder);
  return folder;
}

function lockMode(path: string, mode: number, restoreMode: number): void {
  chmodSync(path, mode);
  lockedPaths.push({ path, mode: restoreMode });
}

function startSingleFeedPortal(): ReturnType<typeof startLoopbackPortal> {
  return startLoopbackPortal(servers, () =>
    Response.json({
      d: {
        total: 1,
        data: [
          {
            id: 101,
            title: feed101.title,
            itemContent: feed101.bodyHtml,
            createdTimestamp: feed101.occurred,
            createdUserName: feed101.authorName,
            attachments: [],
          },
        ],
      },
    }),
  );
}

describe("agent-wiki-core connector-kit conformance and read-only OriginalResolver", () => {
  test("passes connectorConformance for union feed and attachment fixtures with live feed resolution", async () => {
    const root = createTempFolder("feed-conformance");
    const { outDir, recordBatch, partyBatch, exportCauseCode } =
      await exportFixtureArchive(root, servers);
    expect(exportCauseCode).toBe("SUCCESS_COMPLETED");
    lockMode(join(outDir, "101"), 0o500, 0o700);
    lockMode(outDir, 0o500, 0o700);

    const liveFetch = startSingleFeedPortal();
    const unavailableFetch = startLoopbackPortal(
      servers,
      () => new Response("Service Unavailable", { status: 503 }),
    );
    const origin = parseFixtureOrigin();
    const session = parseFixtureSession();
    const liveResolver = sourceLocatorAdapter({
      portal: portalAdapter({ fetchFn: liveFetch, timeoutMilliseconds: 5_000 }),
      origin,
      session,
      outputFolder: outDir,
    });
    const unreachableResolver = sourceLocatorAdapter({
      portal: portalAdapter({
        fetchFn: unavailableFetch,
        timeoutMilliseconds: 5_000,
      }),
      origin,
      session,
      outputFolder: outDir,
    });

    const subject = buildConformanceSubject({
      sampleBatches: [recordBatch, partyBatch],
      live: liveResolver,
      unreachable: unreachableResolver,
      existingLocator: "compass:feed/v1.bgeydc",
      expectedText: feed101.bodyText,
      deletedLocator: makeCompassLocator({
        kind: "feed",
        item: makeFeedItem({
          feedItemId: 999999,
          title: "Gone",
          bodyText: "X",
        }),
      }),
      unknownVersionLocator: "compass:feed/v2.ba",
    });

    expect(await connectorConformance(subject)).toEqual([]);
  });

  test("passes connectorConformance for offline attachment resolution on 0o500 out-dir with zero HTTP calls", async () => {
    const root = createTempFolder("attachment-conformance");
    const { outDir, recordBatch, partyBatch, exportCauseCode } =
      await exportFixtureArchive(root, servers);
    expect(exportCauseCode).toBe("SUCCESS_COMPLETED");
    const pdfPath = join(outDir, "101", "501-permission-slip.pdf");
    const unreadableDir = join(root, "unreadable-archive");
    mkdirSync(unreadableDir, { recursive: true });
    lockMode(pdfPath, 0o400, 0o600);
    lockMode(join(outDir, "101"), 0o500, 0o700);
    lockMode(outDir, 0o500, 0o700);
    lockMode(unreadableDir, 0o000, 0o700);

    let portalCallCount = 0;
    const countingPortal = {
      requestJson: () => {
        portalCallCount += 1;
        return Promise.resolve({
          kind: "unavailable" as const,
          reason: "HTTP must not be called for offline Attachment resolution.",
        });
      },
    };
    const origin = parseFixtureOrigin();
    const session = parseFixtureSession();
    const liveResolver = sourceLocatorAdapter({
      portal: countingPortal,
      origin,
      session,
      outputFolder: outDir,
    });
    const unreadableResolver = sourceLocatorAdapter({
      portal: countingPortal,
      origin,
      session,
      outputFolder: unreadableDir,
    });

    const expectedMetadataText = [
      "Archived Compass Attachment",
      "attachmentId: 501",
      "feedItemId: 101",
      "fileName: 501-permission-slip.pdf",
      "archivePath: 101/501-permission-slip.pdf",
      `sizeBytes: ${String(rawBinaryPdfBytes.byteLength)}`,
      `sha256: ${expectedPdfSha256}`,
    ].join("\n");

    const subject = buildConformanceSubject({
      sampleBatches: [recordBatch, partyBatch],
      live: liveResolver,
      unreachable: unreadableResolver,
      existingLocator: "compass:attachment/v1.bguydc",
      expectedText: expectedMetadataText,
      deletedLocator: makeCompassLocator({
        kind: "attachment",
        feedItemId: 101,
        occurred: feed101.occurred,
        attachment: makeAttachment({
          attachmentId: 888888,
          name: "missing.pdf",
        }),
      }),
      unknownVersionLocator: "compass:attachment/v2.ba",
      identityOriginal: {
        kind: "attachment",
        feedItemId: 101,
        occurred: feed101.occurred,
        attachment: attachment501,
      },
      identityEdited: {
        kind: "attachment",
        feedItemId: 101,
        occurred: "2026-12-11T09:00:00Z",
        attachment: makeAttachment({
          attachmentId: 501,
          name: "permission-slip-renamed.pdf",
        }),
      },
      longPrefixFirst: {
        kind: "attachment",
        feedItemId: 101,
        occurred: feed101.occurred,
        attachment: makeAttachment({
          attachmentId: 200000000000001,
          name: `${sharedLongPrefix}A.pdf`,
        }),
      },
      longPrefixSecond: {
        kind: "attachment",
        feedItemId: 101,
        occurred: feed101.occurred,
        attachment: makeAttachment({
          attachmentId: 200000000000002,
          name: `${sharedLongPrefix}B.pdf`,
        }),
      },
    });

    expect(await connectorConformance(subject)).toEqual([]);
    expect(portalCallCount).toBe(0);
    expect(expectedMetadataText).not.toContain("%PDF-1.4");
  });

  test("distinguishes ENOENT from EACCES, symlink, size cap, invalid UTF-8, expired session, truncation, and abort", async () => {
    const root = createTempFolder("edge-cases");
    const outDir = join(root, "archive");
    const itemDir = join(outDir, "101");
    mkdirSync(itemDir, { recursive: true });
    writeFileSync(join(itemDir, "501-notice.pdf"), rawBinaryPdfBytes);

    const symlinkTarget = join(root, "outside.pdf");
    writeFileSync(symlinkTarget, "outside");
    symlinkSync(symlinkTarget, join(itemDir, "502-link.pdf"));

    const lockedFile = join(itemDir, "503-locked.pdf");
    writeFileSync(lockedFile, "secret-locked");
    lockMode(lockedFile, 0o000, 0o600);

    const lockedItemDir = join(outDir, "102");
    mkdirSync(lockedItemDir, { recursive: true });
    writeFileSync(join(lockedItemDir, "504-hidden.pdf"), "hidden");
    lockMode(lockedItemDir, 0o000, 0o700);

    let portalCalls = 0;
    const expiredPortal = {
      requestJson: () => {
        portalCalls += 1;
        return Promise.resolve({ kind: "expired" as const });
      },
    };
    const origin = parseFixtureOrigin();
    const session = parseFixtureSession();
    const resolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: outDir,
    });
    const missingRootResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: join(root, "does-not-exist"),
    });
    const smallCapResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: outDir,
      maxArchivedBytes: 4,
    });
    const invalidUtf8PathResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: `${outDir}-\ud800`,
    });
    const abortedController = new AbortController();
    abortedController.abort(new Error("cancelled"));
    const abortedResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: outDir,
      signal: abortedController.signal,
    });
    const truncatedResolver = sourceLocatorAdapter({
      portal: {
        requestJson: () =>
          Promise.resolve({
            kind: "ok" as const,
            body: {
              d: {
                total: 20,
                data: [
                  {
                    id: 201,
                    title: "Other item",
                    itemContent: "<p>Other</p>",
                    createdTimestamp: "2026-12-10T09:00:00Z",
                    attachments: [],
                  },
                ],
              },
            },
          }),
      },
      origin,
      session,
      outputFolder: outDir,
      maxFeedPages: 1,
    });

    const loc502 = makeCompassLocator({
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: makeAttachment({ attachmentId: 502, name: "link.pdf" }),
    });
    const loc503 = makeCompassLocator({
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: makeAttachment({ attachmentId: 503, name: "locked.pdf" }),
    });
    const loc504 = makeCompassLocator({
      kind: "attachment",
      feedItemId: 102,
      occurred: feed101.occurred,
      attachment: makeAttachment({ attachmentId: 504, name: "hidden.pdf" }),
    });

    expect(await missingRootResolver("compass:attachment/v1.bguydc")).toEqual({
      status: "not-found",
    });
    expect(await resolver(loc502)).toEqual({ status: "unavailable" });
    expect(await resolver(loc503)).toEqual({ status: "unavailable" });
    expect(await resolver(loc504)).toEqual({ status: "unavailable" });
    expect(await smallCapResolver("compass:attachment/v1.bguydc")).toEqual({
      status: "unavailable",
    });
    expect(
      await invalidUtf8PathResolver("compass:attachment/v1.bguydc"),
    ).toEqual({ status: "unavailable" });
    expect(await abortedResolver("compass:attachment/v1.bguydc")).toEqual({
      status: "unavailable",
    });
    expect(await resolver("compass:v1:feed:101")).toEqual({
      status: "not-found",
    });
    expect(await resolver("compass:feed/v1.bad!")).toEqual({
      status: "not-found",
    });
    expect(portalCalls).toBe(0);

    expect(await resolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
    expect(portalCalls).toBe(1);
    expect(await abortedResolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
    expect(portalCalls).toBe(1);
    expect(await truncatedResolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
  });

  test("planted negative controls catch mutated opaqueCode, dropped statuses, contact leaks, and disk writes on 0o500 out-dir", async () => {
    const root = createTempFolder("negative-controls");
    const { outDir, recordBatch, exportCauseCode } = await exportFixtureArchive(
      root,
      servers,
    );
    expect(exportCauseCode).toBe("SUCCESS_COMPLETED");
    lockMode(join(outDir, "101"), 0o500, 0o700);
    lockMode(outDir, 0o500, 0o700);

    expect(() =>
      writeFileSync(join(outDir, "planted-write.tmp"), "blocked"),
    ).toThrow(/EACCES|permission denied/i);

    const origin = parseFixtureOrigin();
    const session = parseFixtureSession();
    const liveResolver = sourceLocatorAdapter({
      portal: portalAdapter({
        fetchFn: startSingleFeedPortal(),
        timeoutMilliseconds: 5_000,
      }),
      origin,
      session,
      outputFolder: outDir,
    });
    const unavailableResolver = sourceLocatorAdapter({
      portal: {
        requestJson: () =>
          Promise.resolve({ kind: "unavailable", reason: "offline" }),
      },
      origin,
      session,
      outputFolder: outDir,
    });

    const baseSubject = buildConformanceSubject({
      sampleBatches: [recordBatch],
      live: liveResolver,
      unreachable: unavailableResolver,
      existingLocator: "compass:feed/v1.bgeydc",
      expectedText: feed101.bodyText,
      deletedLocator: makeCompassLocator({
        kind: "feed",
        item: makeFeedItem({
          feedItemId: 777777,
          title: "Gone",
          bodyText: "X",
        }),
      }),
      unknownVersionLocator: "compass:feed/v2.ba",
    });

    const mutatedCodeFindings = await connectorConformance({
      ...baseSubject,
      recordedLocators: [
        { version: 1, locator: "compass:feed/v1.bgeydd", identity: "feed:101" },
      ],
    });
    expect(mutatedCodeFindings).toContainEqual({
      check: "identity-round-trip",
      kind: "recorded-locator-mismatch",
    });

    const droppedVersionUnknownFindings = await connectorConformance({
      ...baseSubject,
      resolver: {
        ...baseSubject.resolver,
        live: async (locator) => {
          const outcome = await liveResolver(locator);
          return outcome.status === "version-unknown"
            ? { status: "not-found" }
            : outcome;
        },
      },
    });
    expect(droppedVersionUnknownFindings).toContainEqual({
      check: "original-resolver",
      kind: "resolver-unknown-version-unexpected",
    });

    const droppedUnavailableFindings = await connectorConformance({
      ...baseSubject,
      resolver: {
        ...baseSubject.resolver,
        unreachable: async (locator) => {
          const outcome = await unavailableResolver(locator);
          return outcome.status === "unavailable"
            ? { status: "not-found" }
            : outcome;
        },
      },
    });
    expect(droppedUnavailableFindings).toContainEqual({
      check: "original-resolver",
      kind: "resolver-unreachable-unexpected",
    });

    const contactLeakFindings = await connectorConformance({
      ...baseSubject,
      makeLocator: (record) =>
        record.kind === "feed" && record.item.feedItemId === 61412345678
          ? "compass:feed/v1.parent@school.example"
          : makeCompassLocator(record),
    });
    expect(contactLeakFindings).toContainEqual({
      check: "locator-grammar-and-contact",
      kind: "contact-value",
    });
  });
});
