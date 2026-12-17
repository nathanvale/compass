import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connectorConformance } from "agent-wiki-core/connector-kit";
import type { OriginalResolver } from "agent-wiki-core/ingestion";
import { portalAdapter } from "../src/portal/adapter.ts";
import { sourceLocatorAdapter } from "../src/commands/source-locator-adapter.ts";
import {
  buildAttachmentConformanceSubject,
  expectedAttachment501Text,
  snapshotArchiveTree,
  withReadOnlyArchive,
} from "./support/feed-conformance-fixture.ts";
import {
  buildConformanceSubject,
  exportFixtureArchive,
  feed101,
  makeCompassLocator,
  makeFeedItem,
  parseFixtureOrigin,
  parseFixtureSession,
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

function wrapWriteOnRead(
  base: OriginalResolver,
  targetPath: string,
  mode: "throw" | "unavailable",
): OriginalResolver {
  return async (locator) => {
    if (locator === "compass:attachment/v1.bguydc") {
      try {
        writeFileSync(targetPath, "write-on-read");
      } catch (error) {
        if (mode === "unavailable") return { status: "unavailable" };
        throw error;
      }
    }
    return await base(locator);
  };
}

describe("agent-wiki-core connector-kit conformance and read-only OriginalResolver", () => {
  test("passes connectorConformance for union feed and attachment fixtures with live feed resolution", async () => {
    const root = createTempFolder("feed-conformance");
    const { outDir, recordBatch, partyBatch, exportCauseCode } =
      await exportFixtureArchive(root, servers);
    expect(exportCauseCode).toBe("SUCCESS_COMPLETED");
    const beforeSnapshot = snapshotArchiveTree(outDir);
    expect(beforeSnapshot.length).toBeGreaterThan(0);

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

    const findings = await withReadOnlyArchive(outDir, () =>
      connectorConformance(subject),
    );
    expect(findings).toEqual([]);
    expect(snapshotArchiveTree(outDir)).toEqual(beforeSnapshot);
  });

  test("passes connectorConformance for offline attachment resolution on 0o500 out-dir with zero HTTP calls", async () => {
    const root = createTempFolder("attachment-conformance");
    const { outDir, recordBatch, partyBatch, exportCauseCode } =
      await exportFixtureArchive(root, servers);
    expect(exportCauseCode).toBe("SUCCESS_COMPLETED");
    const beforeSnapshot = snapshotArchiveTree(outDir);
    expect(beforeSnapshot.length).toBeGreaterThan(0);
    const unreadableDir = join(root, "unreadable-archive");
    mkdirSync(unreadableDir, { recursive: true });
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

    const subject = buildAttachmentConformanceSubject({
      sampleBatches: [recordBatch, partyBatch],
      live: liveResolver,
      unreachable: unreadableResolver,
    });

    const findings = await withReadOnlyArchive(outDir, () =>
      connectorConformance(subject),
    );
    expect(findings).toEqual([]);
    expect(snapshotArchiveTree(outDir)).toEqual(beforeSnapshot);
    expect(portalCallCount).toBe(0);
    expect(expectedAttachment501Text).not.toContain("%PDF-1.4");
  });

  test("stops feed locator paging early once targetFeedItemId matches on a feed exceeding maxFeedPages", async () => {
    const root = createTempFolder("early-stop-paging");
    const outDir = join(root, "archive");
    mkdirSync(outDir, { recursive: true });

    const totalItems = 30;
    const allItems = Array.from({ length: totalItems }, (_, index) => {
      const id = 101 + index;
      const bodyText =
        id === 101 ? feed101.bodyText : `Page notice ${String(id)}.`;
      return {
        id,
        title: `Notice ${String(id)}`,
        itemContent: `<p>${bodyText}</p>`,
        createdTimestamp: "2026-12-10T09:00:00Z",
        createdUserName: "School Office",
        attachments: [],
      };
    });

    let portalRequestCount = 0;
    const pagedFetch = startLoopbackPortal(servers, async (request) => {
      portalRequestCount += 1;
      const body: unknown = await request.json();
      const rawStart: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "start")
          : 0;
      const rawLimit: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "limit")
          : 10;
      const start = typeof rawStart === "number" ? rawStart : 0;
      const limit = typeof rawLimit === "number" ? rawLimit : 10;
      return Response.json({
        d: {
          total: totalItems,
          data: allItems.slice(start, start + limit),
        },
      });
    });

    const resolver = sourceLocatorAdapter({
      portal: portalAdapter({
        fetchFn: pagedFetch,
        timeoutMilliseconds: 5_000,
      }),
      origin: parseFixtureOrigin(),
      session: parseFixtureSession(),
      outputFolder: outDir,
      maxFeedPages: 2,
    });

    const page1Locator = makeCompassLocator({
      kind: "feed",
      item: makeFeedItem({
        feedItemId: 101,
        title: "Notice 101",
        bodyText: "x",
      }),
    });
    const page2Locator = makeCompassLocator({
      kind: "feed",
      item: makeFeedItem({
        feedItemId: 111,
        title: "Notice 111",
        bodyText: "x",
      }),
    });
    const absentLocator = makeCompassLocator({
      kind: "feed",
      item: makeFeedItem({
        feedItemId: 999999,
        title: "Absent",
        bodyText: "x",
      }),
    });

    expect(await resolver(page1Locator)).toEqual({
      status: "found",
      text: feed101.bodyText,
    });
    expect(portalRequestCount).toBe(1);

    portalRequestCount = 0;
    expect(await resolver(page2Locator)).toEqual({
      status: "found",
      text: "Page notice 111.",
    });
    expect(portalRequestCount).toBe(2);

    portalRequestCount = 0;
    expect(await resolver(absentLocator)).toEqual({
      status: "unavailable",
    });
    expect(portalRequestCount).toBe(2);
  });

  test("planted negative controls catch mutated opaqueCode, dropped statuses, contact leaks, and write-on-read resolvers", async () => {
    const root = createTempFolder("negative-controls");
    const { outDir, recordBatch, exportCauseCode } = await exportFixtureArchive(
      root,
      servers,
    );
    expect(exportCauseCode).toBe("SUCCESS_COMPLETED");
    const beforeSnapshot = snapshotArchiveTree(outDir);
    expect(beforeSnapshot).toContain("dir:101");
    expect(beforeSnapshot).toContain("dir:61412345678");

    const unreadableDir = join(root, "unreadable-archive");
    mkdirSync(unreadableDir, { recursive: true });
    lockMode(unreadableDir, 0o000, 0o700);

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
      outputFolder: unreadableDir,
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

    const attachmentSubject = buildAttachmentConformanceSubject({
      sampleBatches: [recordBatch],
      live: liveResolver,
      unreachable: unavailableResolver,
    });

    const lockedWriteControls = await withReadOnlyArchive(outDir, async () => {
      const rootWriteFindings = await connectorConformance({
        ...attachmentSubject,
        resolver: {
          ...attachmentSubject.resolver,
          live: wrapWriteOnRead(
            liveResolver,
            join(outDir, "planted-root-write.tmp"),
            "throw",
          ),
        },
      });
      const subdirWriteFindings = await connectorConformance({
        ...attachmentSubject,
        resolver: {
          ...attachmentSubject.resolver,
          live: wrapWriteOnRead(
            liveResolver,
            join(outDir, "101", "planted-read-write.tmp"),
            "throw",
          ),
        },
      });
      const unavailableWriteFindings = await connectorConformance({
        ...attachmentSubject,
        resolver: {
          ...attachmentSubject.resolver,
          live: wrapWriteOnRead(
            liveResolver,
            join(outDir, "61412345678", "planted-read-write.tmp"),
            "unavailable",
          ),
        },
      });
      return {
        rootWriteFindings,
        subdirWriteFindings,
        unavailableWriteFindings,
        duringSnapshot: snapshotArchiveTree(outDir),
      };
    });
    expect(lockedWriteControls.rootWriteFindings).toContainEqual({
      check: "original-resolver",
      kind: "resolver-threw",
    });
    expect(lockedWriteControls.subdirWriteFindings).toContainEqual({
      check: "original-resolver",
      kind: "resolver-threw",
    });
    expect(lockedWriteControls.unavailableWriteFindings).toContainEqual({
      check: "original-resolver",
      kind: "resolver-existing-not-found",
    });
    expect(lockedWriteControls.duringSnapshot).toEqual(beforeSnapshot);

    const writableWriteFindings = await connectorConformance({
      ...attachmentSubject,
      resolver: {
        ...attachmentSubject.resolver,
        live: wrapWriteOnRead(
          liveResolver,
          join(outDir, "101", "planted-writable-side-effect.tmp"),
          "throw",
        ),
      },
    });
    expect(writableWriteFindings).toEqual([]);
    const afterWritableSnapshot = snapshotArchiveTree(outDir);
    expect(afterWritableSnapshot).not.toEqual(beforeSnapshot);
    expect(
      afterWritableSnapshot.some((row) =>
        row.startsWith("entry:101/planted-writable-side-effect.tmp:"),
      ),
    ).toBe(true);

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
