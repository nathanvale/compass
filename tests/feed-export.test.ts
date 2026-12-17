import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkBatch } from "agent-wiki-core/ingestion";
import { attachmentAdapter } from "../src/portal/attachment-adapter.ts";
import { buildCli } from "../src/commands.ts";
import { feedIngestionDeclarations } from "../src/feed/rules.ts";
import { portalAdapter } from "../src/portal/adapter.ts";
import { RedactedSession } from "../src/portal/rules.ts";
import { portalSessionProbe } from "../src/portal/session-probe.ts";
import {
  exampleOrigin,
  runEnvelope,
  runFullEnvelope,
  startLoopbackPortal,
  syntheticCookie,
  writeSecureConfig,
} from "./support/session-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const browserConfig = {
  kind: "browser-cookie-only",
  portalOrigin: exampleOrigin,
} as const;
const validPartyKey = `pk1_${"a".repeat(64)}`;
const tempFolders: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.stop(true);
  }
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function createTempFolder(prefix: string): string {
  const folder = testFolder(prefix);
  tempFolders.push(folder);
  return folder;
}

function buildExportArgs(options: {
  readonly outDir: string;
  readonly batchOut: string;
  readonly since?: string;
  readonly until?: string;
  readonly record?: string | null;
  readonly party?: string;
}): readonly string[] {
  const args = [
    "feed",
    "export",
    "--since",
    options.since ?? "2026-12-10T00:00:00Z",
    "--until",
    options.until ?? "2026-12-11T00:00:00Z",
  ];
  const record = options.record === undefined ? "child-1" : options.record;
  if (record !== null) args.push("--record", record);
  if (options.party !== undefined) args.push("--party", options.party);
  args.push(
    "--out-dir",
    options.outDir,
    "--batch-out",
    options.batchOut,
    "--json",
  );
  return args;
}

function createStoredSessionAdapter() {
  const session = RedactedSession.parse(syntheticCookie);
  if (!session.ok) throw new Error("Invalid fixture cookie.");
  return {
    read: () => Promise.resolve(session.value),
    write: () => Promise.resolve(true),
  };
}

function setupExportCli(options: {
  readonly handler: (request: Request) => Response | Promise<Response>;
  readonly maxFeedPages?: number;
}) {
  const root = createTempFolder("compass-export-");
  const configDir = writeSecureConfig(root, browserConfig);
  const stateDir = join(root, "state");
  const outDir = join(root, "archive");
  const batchOut = join(root, "batch.json");
  const loopbackFetch = startLoopbackPortal(servers, options.handler);
  const cli = buildCli({
    configFolder: { ok: true, value: configDir },
    stateFolder: { ok: true, value: stateDir },
    sessionAdapter: createStoredSessionAdapter(),
    probeSession: portalSessionProbe(loopbackFetch),
    portal: portalAdapter({
      fetchFn: loopbackFetch,
      timeoutMilliseconds: 5_000,
    }),
    attachments: attachmentAdapter({
      fetchFn: loopbackFetch,
      timeoutMilliseconds: 5_000,
    }),
    ...(options.maxFeedPages === undefined
      ? {}
      : { maxFeedPages: options.maxFeedPages }),
  });
  return { root, outDir, batchOut, cli };
}

function buildTwelveFeedItems(): readonly Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (let index = 0; index < 12; index += 1) {
    const day = String(12 - index).padStart(2, "0");
    const id = 1000 + index;
    items.push({
      id,
      title: `Notice ${String(id)}`,
      content: `<p>Body for ${String(id)}</p>`,
      createdTimestamp: `2026-12-${day}T09:00:00Z`,
      attachments:
        index === 0 || index === 11
          ? [
              {
                id: 5000 + index,
                name: `doc-${String(index)}.pdf`,
                path: `/Services/FileDownload/FileRequestHandler?file=${String(5000 + index)}`,
                type: 2,
              },
            ]
          : [],
    });
  }
  return items;
}

describe("compass feed export CLI integration", () => {
  test("pages > 10 items with lookback, archives PDFs idempotently, and writes valid BatchV1 passing checkBatch", async () => {
    const allItems = buildTwelveFeedItems();
    let attachmentFetches = 0;
    const { outDir, batchOut, cli } = setupExportCli({
      handler: async (request) => {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/Services/FileDownload/")) {
          attachmentFetches += 1;
          return new Response("%PDF-1.7 synthetic", { status: 200 });
        }
        const body: unknown = await request.json();
        const start =
          typeof body === "object" &&
          body !== null &&
          Object.hasOwn(body, "start")
            ? Number(Reflect.get(body, "start"))
            : 0;
        return Response.json({
          d: { data: allItems.slice(start, start + 5), total: allItems.length },
        });
      },
    });

    const args = [
      "feed",
      "export",
      "--since",
      "2026-12-08T00:00:00Z",
      "--until",
      "2026-12-13T00:00:00Z",
      "--record",
      "school-child-1",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ];
    const firstRun = await runEnvelope(cli, args);
    expect(firstRun).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
      data: {
        feedItemCount: 12,
        batchItemCount: 14,
        downloadedCount: 2,
        alreadyPresentCount: 0,
      },
    });
    expect(attachmentFetches).toBe(2);

    const parsed: unknown = JSON.parse(readFileSync(batchOut, "utf8"));
    const checked = checkBatch(parsed, feedIngestionDeclarations);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.value.window.from).toBe("2026-12-01T00:00:00.000Z");
      expect(checked.value.window.through).toBe("2026-12-13T00:00:00Z");
      expect(checked.value.records).toEqual(["school-child-1"]);
      expect(checked.value.items.every((item) => item.text === undefined)).toBe(
        true,
      );
      expect(
        checked.value.items.every(
          (item) =>
            item.locator.startsWith("compass:feed/v1.b") ||
            item.locator.startsWith("compass:attachment/v1.b"),
        ),
      ).toBe(true);
    }

    const replayRun = await runEnvelope(cli, args);
    expect(replayRun).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
      data: { downloadedCount: 0, alreadyPresentCount: 2 },
    });
    expect(attachmentFetches).toBe(2);
  });

  test("supports --party and --store-epoch and passes checkBatch", async () => {
    const { outDir, batchOut, cli } = setupExportCli({
      handler: () =>
        Response.json({
          d: {
            data: [
              {
                id: 777,
                title: "Party Notice",
                content: "<p>Text omitted in BatchV1</p>",
                createdTimestamp: "2026-12-10T09:00:00Z",
                attachments: [],
              },
            ],
            total: 1,
          },
        }),
    });

    const run = await runEnvelope(cli, [
      "feed",
      "export",
      "--since",
      "2026-12-10T00:00:00Z",
      "--until",
      "2026-12-11T00:00:00Z",
      "--lookback-days",
      "0",
      "--party",
      validPartyKey,
      "--store-epoch",
      "4",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(run).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
      data: { feedItemCount: 1, batchItemCount: 1 },
    });

    const parsed: unknown = JSON.parse(readFileSync(batchOut, "utf8"));
    const checked = checkBatch(parsed, feedIngestionDeclarations);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.value.records).toEqual([]);
      expect(checked.value.parties).toEqual([validPartyKey]);
      expect(Number(checked.value.storeEpoch)).toBe(4);
      expect(checked.value.items[0]?.party).toBe(validPartyKey);
      expect(checked.value.items[0]?.record).toBeUndefined();
    }
  });

  test("refuses writing --batch-out on partial download or 50-page truncation", async () => {
    const partial = setupExportCli({
      handler: (request) => {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/Services/FileDownload/")) {
          return new Response("Unavailable", { status: 503 });
        }
        return Response.json({
          d: {
            data: [
              {
                id: 801,
                title: "Has failing attachment",
                content: "<p>Body</p>",
                createdTimestamp: "2026-12-10T09:00:00Z",
                attachments: [
                  {
                    id: 901,
                    name: "broken.pdf",
                    path: "/Services/FileDownload/FileRequestHandler?file=901",
                    type: 2,
                  },
                ],
              },
            ],
            total: 1,
          },
        });
      },
    });
    const partialResult = await runFullEnvelope(
      partial.cli,
      buildExportArgs({
        outDir: partial.outDir,
        batchOut: partial.batchOut,
        record: "school-child-1",
      }),
    );
    expect(partialResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
    });
    expect(existsSync(partial.batchOut)).toBe(false);

    const truncated = setupExportCli({
      maxFeedPages: 2,
      handler: async (request) => {
        const body: unknown = await request.json();
        const start =
          typeof body === "object" && body !== null
            ? Number(Reflect.get(body, "start"))
            : 0;
        return Response.json({
          d: [
            {
              id: 400 + start,
              title: `Page Item ${String(start)}`,
              createdTimestamp: "2026-12-10T09:00:00Z",
            },
          ],
        });
      },
    });
    const truncatedResult = await runFullEnvelope(
      truncated.cli,
      buildExportArgs({
        outDir: truncated.outDir,
        batchOut: truncated.batchOut,
        record: "school-child-1",
      }),
    );
    expect(truncatedResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
    });
    expect(existsSync(truncated.batchOut)).toBe(false);
  });

  test("refuses invalid subject, inverted window, and symlink --batch-out", async () => {
    const { root, outDir, batchOut, cli } = setupExportCli({
      handler: () => Response.json({ d: { data: [], total: 0 } }),
    });

    const bothSubjects = await runEnvelope(
      cli,
      buildExportArgs({ outDir, batchOut, party: validPartyKey }),
    );
    expect(bothSubjects).toMatchObject({
      exitCode: 2,
      causeCode: "USAGE_INVALID_INVOCATION",
    });

    const neitherSubject = await runEnvelope(
      cli,
      buildExportArgs({ outDir, batchOut, record: null }),
    );
    expect(neitherSubject).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_PRECONDITION_UNMET",
    });

    const invertedWindow = await runEnvelope(
      cli,
      buildExportArgs({
        outDir,
        batchOut,
        since: "2026-12-11T00:00:00Z",
        until: "2026-12-10T00:00:00Z",
      }),
    );
    expect(invertedWindow).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
    });

    const realTarget = join(root, "real-target.json");
    writeFileSync(realTarget, "{}");
    const symlinkBatch = join(root, "link-batch.json");
    symlinkSync(realTarget, symlinkBatch);
    const symlinkResult = await runEnvelope(
      cli,
      buildExportArgs({ outDir, batchOut: symlinkBatch }),
    );
    expect(symlinkResult).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
    });
  });

  test("refuses contact-value --record values upfront with DOMAIN_PRECONDITION_UNMET without touching the Portal", async () => {
    let portalRequests = 0;
    const { outDir, batchOut, cli } = setupExportCli({
      handler: () => {
        portalRequests += 1;
        return Response.json({ d: { data: [], total: 0 } });
      },
    });

    for (const badRecord of ["alice@example.com", "+61400111222"]) {
      const result = await runEnvelope(
        cli,
        buildExportArgs({ outDir, batchOut, record: badRecord }),
      );
      expect(result).toMatchObject({
        exitCode: 3,
        causeCode: "DOMAIN_PRECONDITION_UNMET",
      });
    }
    expect(portalRequests).toBe(0);
    expect(existsSync(batchOut)).toBe(false);
  });

  test("refuses --batch-out inside --out-dir upfront with DOMAIN_COMPASS_PATH_REFUSED", async () => {
    let portalRequests = 0;
    const { outDir, cli } = setupExportCli({
      handler: () => {
        portalRequests += 1;
        return Response.json({ d: { data: [], total: 0 } });
      },
    });
    const nestedBatchOut = join(outDir, "1001", "901-note.pdf");
    const envelope = await runFullEnvelope(
      cli,
      buildExportArgs({ outDir, batchOut: nestedBatchOut }),
    );
    expect(envelope.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
    });
    expect(envelope.message).toContain("--batch-out");
    expect(envelope.message).toContain("--out-dir");
    expect(envelope.message).toContain("Repair:");
    expect(portalRequests).toBe(0);
    expect(existsSync(nestedBatchOut)).toBe(false);
    expect(existsSync(outDir)).toBe(false);
  });

  test("names the failing --since or --until flag in window refusal messages", async () => {
    let portalRequests = 0;
    const { outDir, batchOut, cli } = setupExportCli({
      handler: () => {
        portalRequests += 1;
        return Response.json({ d: { data: [], total: 0 } });
      },
    });

    const invalidSince = await runFullEnvelope(
      cli,
      buildExportArgs({ outDir, batchOut, since: "not-a-timestamp" }),
    );
    expect(invalidSince.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
    });
    expect(invalidSince.message.split("\n")[0]).toContain("--since");

    const invalidUntil = await runFullEnvelope(
      cli,
      buildExportArgs({ outDir, batchOut, until: "not-a-timestamp" }),
    );
    expect(invalidUntil.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
    });
    expect(invalidUntil.message.split("\n")[0]).toContain("--until");
    expect(portalRequests).toBe(0);
  });
});
