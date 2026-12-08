import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildCli } from "../src/commands.ts";
import { portalAdapter } from "../src/portal-adapter.ts";
import { readFeedText } from "../src/portal-window.ts";
import { RedactedSession } from "../src/rules.ts";
import { portalSessionProbe } from "../src/session-adapter.ts";
import {
  exampleOrigin,
  runEnvelope,
  runFullEnvelope,
  startLoopbackPortal,
  syntheticCookie,
  writeSecureConfig,
} from "./support/session-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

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

function createStoredSessionAdapter(storeSession: boolean) {
  const session = RedactedSession.parse(syntheticCookie);
  if (!session.ok) throw new Error("Invalid fixture values.");
  return {
    read: () => Promise.resolve(storeSession ? session.value : null),
    write: () => Promise.resolve(true),
  };
}

function setupFeedCli(options: {
  readonly portalJson?: unknown;
  readonly storeSession?: boolean;
  readonly handler: (request: Request) => Response | Promise<Response>;
  readonly timeoutMilliseconds?: number;
}) {
  const root = createTempFolder("compass-feed-");
  const configDir =
    options.portalJson === undefined
      ? join(root, "missing-config")
      : writeSecureConfig(root, options.portalJson);
  const stateDir = join(root, "state");
  const adapter = createStoredSessionAdapter(options.storeSession !== false);
  const loopbackFetch = startLoopbackPortal(servers, options.handler);
  const cli = buildCli({
    configFolder: { ok: true, value: configDir },
    stateFolder: { ok: true, value: stateDir },
    sessionAdapter: adapter,
    probeSession: portalSessionProbe(loopbackFetch),
    portal: portalAdapter({
      fetchFn: loopbackFetch,
      timeoutMilliseconds: options.timeoutMilliseconds ?? 5_000,
    }),
    readStdin: () => Promise.resolve(""),
  });
  return { root, configDir, stateDir, cli };
}

const threePageFixture = [
  [
    {
      id: 105,
      title: "After Window",
      content: "<p>Too new</p>",
      createdTimestamp: "2026-12-06T12:00:00Z",
      userName: "Principal",
      priority: false,
      isRead: false,
      tags: ["General"],
      attachments: [],
    },
    {
      id: 104,
      title: "At Exact Until",
      content: "<p>Excluded by half-open upper bound</p>",
      createdTimestamp: "2026-12-05T00:00:00Z",
      userName: "Office",
      priority: false,
      isRead: true,
      tags: [],
      attachments: [],
    },
  ],
  [
    {
      id: 103,
      title: "Swim Carnival",
      content:
        "<p>Bring <b>bathers</b> &amp; towel.<br/>Starts&nbsp;at 9&#39;am &ndash; pool.</p><script>alert(1)</script>",
      createdTimestamp: "2026-12-04T09:30:00Z",
      userName: "Sport Coordinator",
      priority: true,
      isRead: false,
      tags: ["Sport", { name: "Year 4" }],
      attachments: [
        {
          id: 501,
          name: "Permission Slip.pdf",
          path: "/Services/FileDownload/FileRequestHandler?FileDownloadType=2&file=501",
          type: 2,
        },
        {
          id: 502,
          name: "Pool Map.png",
          path: "/Services/FileDownload/FileRequestHandler?FileDownloadType=1&file=502",
          type: 1,
        },
        {
          id: 503,
          name: "Extra.bin",
          path: "/Services/FileDownload/FileRequestHandler?FileDownloadType=9&file=503",
          type: 9,
        },
      ],
    },
    {
      id: 102,
      title: "At Exact Since",
      content: "<div>Included by half-open lower bound</div>",
      createdTimestamp: "2026-12-02T00:00:00Z",
      userName: "Class Teacher",
      priority: false,
      isRead: true,
      tags: ["Class"],
      attachments: [],
    },
  ],
  [
    {
      id: 101,
      title: "Before Window",
      content: "<p>Older than since</p>",
      createdTimestamp: "2026-12-01T23:59:59Z",
      userName: "Office",
      priority: false,
      isRead: true,
      tags: [],
      attachments: [],
    },
  ],
] as const;

describe("compass feed list", () => {
  test("pages across 3 loopback pages with exact [since, until) half-open bounds and writes 0 files", async () => {
    const requestedStarts: number[] = [];
    const seenCookies: string[] = [];
    const { configDir, stateDir, cli } = setupFeedCli({
      portalJson: {
        kind: "browser-cookie-only",
        portalOrigin: exampleOrigin,
      },
      handler: async (request) => {
        seenCookies.push(request.headers.get("cookie") ?? "");
        const body: unknown = await request.json();
        const start =
          typeof body === "object" &&
          body !== null &&
          Object.hasOwn(body, "start")
            ? Number(Reflect.get(body, "start"))
            : 0;
        requestedStarts.push(start);
        const page =
          start === 0
            ? threePageFixture[0]
            : start === 2
              ? threePageFixture[1]
              : start === 4
                ? threePageFixture[2]
                : [];
        return Response.json({ d: { data: page, total: 5 } }, { status: 200 });
      },
    });

    const configFilesBefore = readdirSync(configDir).sort();
    expect(existsSync(stateDir)).toBe(false);

    const envelope = await runFullEnvelope(cli, [
      "feed",
      "list",
      "--since",
      "2026-12-02T00:00:00Z",
      "--until",
      "2026-12-05T00:00:00Z",
      "--json",
    ]);

    expect(envelope.result).toMatchObject({
      exitCode: 0,
      outcome: "success",
      causeCode: "SUCCESS_UNCHANGED",
      data: {
        portalOrigin: exampleOrigin,
        window: {
          since: "2026-12-02T00:00:00Z",
          until: "2026-12-05T00:00:00Z",
        },
        limit: 10,
        count: 2,
        items: [
          {
            feedItemId: 103,
            locator: "compass:v1:feed:103",
            title: "Swim Carnival",
            bodyText: "Bring bathers & towel.\nStarts at 9'am - pool.",
            occurred: "2026-12-04T09:30:00Z",
            authorName: "Sport Coordinator",
            priority: "high",
            readState: "unread",
            tags: ["Sport", "Year 4"],
            attachments: [
              {
                attachmentId: 501,
                locator: "compass:v1:attachment:501",
                name: "Permission Slip.pdf",
                path: "/Services/FileDownload/FileRequestHandler?FileDownloadType=2&file=501",
                kind: "document",
              },
              {
                attachmentId: 502,
                locator: "compass:v1:attachment:502",
                name: "Pool Map.png",
                path: "/Services/FileDownload/FileRequestHandler?FileDownloadType=1&file=502",
                kind: "image",
              },
              {
                attachmentId: 503,
                locator: "compass:v1:attachment:503",
                name: "Extra.bin",
                path: "/Services/FileDownload/FileRequestHandler?FileDownloadType=9&file=503",
                kind: "unknown",
              },
            ],
          },
          {
            feedItemId: 102,
            locator: "compass:v1:feed:102",
            title: "At Exact Since",
            bodyText: "Included by half-open lower bound",
            occurred: "2026-12-02T00:00:00Z",
            priority: "normal",
            readState: "read",
          },
        ],
      },
    });
    expect(envelope.message).toContain("Swim Carnival");
    expect(envelope.message).toContain("(3 attachments)");
    expect(requestedStarts).toEqual([0, 2, 4]);
    expect(seenCookies).toEqual([
      syntheticCookie,
      syntheticCookie,
      syntheticCookie,
    ]);
    expect(JSON.stringify(envelope)).not.toContain(syntheticCookie);
    expect(readdirSync(configDir).sort()).toEqual(configFilesBefore);
    expect(existsSync(stateDir)).toBe(false);
  });

  test("honors --limit and decodes HTML entities cleanly", async () => {
    expect(
      readFeedText(
        "<style>.x{}</style><p>Hello&nbsp;world &mdash; &#x27;ok&#x27;</p><br>Next",
      ),
    ).toBe("Hello world - 'ok'\nNext");

    const { cli } = setupFeedCli({
      portalJson: {
        kind: "browser-cookie-only",
        portalOrigin: exampleOrigin,
      },
      handler: () =>
        Response.json(
          {
            d: [
              {
                id: 201,
                title: "First",
                content: "<p>One</p>",
                createdTimestamp: "2026-12-05T10:00:00Z",
              },
              {
                id: 202,
                title: "Second",
                content: "<p>Two</p>",
                createdTimestamp: "2026-12-04T10:00:00Z",
              },
            ],
          },
          { status: 200 },
        ),
    });

    const result = await runEnvelope(cli, [
      "feed",
      "list",
      "--limit",
      "1",
      "--json",
    ]);
    expect(result).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_UNCHANGED",
      data: {
        limit: 1,
        count: 1,
        items: [{ feedItemId: 201, locator: "compass:v1:feed:201" }],
      },
    });
  });

  test("refuses invalid --limit, invalid timestamps, and since >= until", async () => {
    const { cli } = setupFeedCli({
      portalJson: {
        kind: "browser-cookie-only",
        portalOrigin: exampleOrigin,
      },
      handler: () => Response.json({ d: [] }, { status: 200 }),
    });

    const badLimit = await runFullEnvelope(cli, [
      "feed",
      "list",
      "--limit",
      "0",
      "--json",
    ]);
    expect(badLimit.result.exitCode).toBe(2);
    expect(badLimit.result.causeCode).toBe("USAGE_INVALID_INVOCATION");

    const badSince = await runFullEnvelope(cli, [
      "feed",
      "list",
      "--since",
      "2026-02-30T00:00:00Z",
      "--json",
    ]);
    expect(badSince.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
    });
    expect(badSince.message).toContain("Repair:");

    const equalBounds = await runFullEnvelope(cli, [
      "feed",
      "list",
      "--since",
      "2026-12-05T00:00:00Z",
      "--until",
      "2026-12-05T00:00:00Z",
      "--json",
    ]);
    expect(equalBounds.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
    });
    expect(equalBounds.message).toContain("Repair:");

    const reversedBounds = await runFullEnvelope(cli, [
      "feed",
      "list",
      "--since",
      "2026-12-06T00:00:00Z",
      "--until",
      "2026-12-05T00:00:00Z",
      "--json",
    ]);
    expect(reversedBounds.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
    });
  });

  test("returns mode-specific expired Session repairs and missing config/session guards", async () => {
    const missingConfig = setupFeedCli({
      handler: () => Response.json({ d: [] }, { status: 200 }),
    });
    const configResult = await runFullEnvelope(missingConfig.cli, [
      "feed",
      "list",
      "--json",
    ]);
    expect(configResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
    });
    expect(configResult.message).toContain("Repair:");

    const missingSession = setupFeedCli({
      portalJson: {
        kind: "browser-cookie-only",
        portalOrigin: exampleOrigin,
      },
      storeSession: false,
      handler: () => Response.json({ d: [] }, { status: 200 }),
    });
    const missingResult = await runFullEnvelope(missingSession.cli, [
      "feed",
      "list",
      "--json",
    ]);
    expect(missingResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
    });

    const browserExpired = setupFeedCli({
      portalJson: {
        kind: "browser-cookie-only",
        portalOrigin: exampleOrigin,
      },
      handler: () =>
        new Response(`Unauthorized ${syntheticCookie}`, { status: 401 }),
    });
    const browserResult = await runFullEnvelope(browserExpired.cli, [
      "feed",
      "list",
      "--json",
    ]);
    expect(browserResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT",
    });
    expect(browserResult.message).toContain("compass session import");
    expect(JSON.stringify(browserResult)).not.toContain(syntheticCookie);

    const onePasswordExpired = setupFeedCli({
      portalJson: {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "school-parent",
        refreshMode: "touch-id",
      },
      handler: () =>
        new Response(null, {
          status: 302,
          headers: { location: "/login.aspx" },
        }),
    });
    const onePasswordResult = await runFullEnvelope(onePasswordExpired.cli, [
      "feed",
      "list",
      "--json",
    ]);
    expect(onePasswordResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
    });
    expect(onePasswordResult.message).toContain("compass session refresh");
  });
});
