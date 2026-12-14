import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCli } from "../src/commands.ts";
import { portalAdapter } from "../src/portal-adapter.ts";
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

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const browserConfig = {
  kind: "browser-cookie-only",
  portalOrigin: exampleOrigin,
} as const;
const alertListJson = ["alert", "list", "--json"] as const;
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

function setupAlertCli(options: {
  readonly portalJson?: unknown;
  readonly storeSession?: boolean;
  readonly handler: (request: Request) => Response | Promise<Response>;
  readonly timeoutMilliseconds?: number;
}) {
  const root = createTempFolder("compass-alert-");
  const configDir =
    options.portalJson === undefined
      ? join(root, "missing-config")
      : writeSecureConfig(root, options.portalJson);
  const stateDir = join(root, "state");
  const session = RedactedSession.parse(syntheticCookie);
  if (!session.ok) throw new Error("Invalid fixture values.");
  const adapter = {
    read: () =>
      Promise.resolve(options.storeSession !== false ? session.value : null),
    write: () => Promise.resolve(true),
  };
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

describe("compass alert list and bounded portal client", () => {
  test("alert list parses active Alerts, emits clean text and JSON, and writes 0 files", async () => {
    const { stateDir, cli } = setupAlertCli({
      portalJson: browserConfig,
      handler: (request) => {
        expect(new URL(request.url).pathname).toBe(
          "/Services/Newsfeed.svc/GetMyAlerts",
        );
        return Response.json(
          {
            d: [
              {
                id: 71,
                title: "Attendance Note Required",
                body: "<p>Please explain <b>Friday</b> absence.</p>",
                isWarning: true,
                dismissible: false,
                linkText: "Submit note",
                linkUrl: "/Organise/Attendance/",
              },
              {
                id: 72,
                title: "Library Notice",
                body: "<p>Return books before term ends.</p>",
                isWarning: false,
                dismissible: true,
                linkText: "",
                linkUrl: null,
              },
            ],
          },
          { status: 200 },
        );
      },
    });

    const envelope = await runFullEnvelope(cli, ["alert", "list", "--json"]);
    expect(envelope.result).toMatchObject({
      exitCode: 0,
      outcome: "success",
      causeCode: "SUCCESS_UNCHANGED",
      data: {
        portalOrigin: exampleOrigin,
        count: 2,
        alerts: [
          {
            alertId: 71,
            title: "Attendance Note Required",
            bodyText: "Please explain Friday absence.",
            bodyHtml: "<p>Please explain <b>Friday</b> absence.</p>",
            isWarning: true,
            dismissible: false,
            linkText: "Submit note",
            linkUrl: "/Organise/Attendance/",
          },
          {
            alertId: 72,
            title: "Library Notice",
            bodyText: "Return books before term ends.",
            isWarning: false,
            dismissible: true,
            linkText: null,
            linkUrl: null,
          },
        ],
      },
    });
    expect(envelope.message).toContain("[warning] Attendance Note Required");
    expect(JSON.stringify(envelope)).not.toContain(syntheticCookie);
    expect(existsSync(stateDir)).toBe(false);
  });

  test("hostile 401 and 500 responses redact Session cookie completely", async () => {
    const unauthorized = setupAlertCli({
      portalJson: {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "school-parent",
        refreshMode: "touch-id",
      },
      handler: () =>
        new Response(`Rejected cookie ${syntheticCookie}`, { status: 401 }),
    });
    const expiredResult = await runFullEnvelope(unauthorized.cli, [
      "alert",
      "list",
      "--json",
    ]);
    expect(expiredResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
    });
    expect(expiredResult.message).toContain("Repair:");
    expect(JSON.stringify(expiredResult)).not.toContain(syntheticCookie);

    const serverError = setupAlertCli({
      portalJson: browserConfig,
      handler: () =>
        new Response(`Server error ${syntheticCookie}`, { status: 503 }),
    });
    const unavailableResult = await runFullEnvelope(serverError.cli, [
      "alert",
      "list",
      "--json",
    ]);
    expect(unavailableResult.result).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      retryable: true,
    });
    expect(unavailableResult.message).toContain("Repair:");
    expect(JSON.stringify(unavailableResult)).not.toContain(syntheticCookie);
  });

  test("response exceeding 10 MiB JSON cap aborts stream cleanly with TRANSIENT_COMPASS_PORTAL_UNAVAILABLE", async () => {
    let chunksSent = 0;
    const chunkPayload = new Uint8Array(256 * 1024).fill(65);
    const { cli } = setupAlertCli({
      portalJson: browserConfig,
      handler: () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (chunksSent === 0) {
              controller.enqueue(new TextEncoder().encode('{"d":["'));
            }
            chunksSent += 1;
            if (chunksSent <= 400) {
              controller.enqueue(chunkPayload);
            } else {
              controller.enqueue(new TextEncoder().encode('"]}'));
              controller.close();
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const result = await runFullEnvelope(cli, ["alert", "list", "--json"]);
    expect(result.result).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      retryable: true,
    });
    expect(result.message).toContain("10 MiB");
    expect(result.message).toContain("Repair:");
    expect(chunksSent).toBeLessThan(100);
  });

  test("stalled loopback server aborts within timeout with exit 75 and subprocess self-exits without leaked timers", async () => {
    const { cli } = setupAlertCli({
      portalJson: browserConfig,
      timeoutMilliseconds: 120,
      handler: (request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    });

    const inProcessResult = await runFullEnvelope(cli, [
      "alert",
      "list",
      "--json",
    ]);
    expect(inProcessResult.result).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      retryable: true,
    });
    expect(inProcessResult.message).toContain("Repair:");

    const stalledServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    });
    servers.push(stalledServer);

    const workspace = createTempFolder("compass-timeout-subproc-");
    const configDir = writeSecureConfig(workspace, browserConfig);
    const harnessPath = join(workspace, "timeout-harness.ts");
    writeFileSync(
      harnessPath,
      [
        `import { runProcess } from ${JSON.stringify(import.meta.resolve("agent-cli-kernel"))};`,
        `import { buildCli } from ${JSON.stringify(join(repoRoot, "src/commands.ts"))};`,
        `import { portalAdapter } from ${JSON.stringify(join(repoRoot, "src/portal-adapter.ts"))};`,
        `import { RedactedSession } from ${JSON.stringify(join(repoRoot, "src/rules.ts"))};`,
        `import { portalSessionProbe } from ${JSON.stringify(join(repoRoot, "src/session-adapter.ts"))};`,
        `const loopbackOrigin = ${JSON.stringify(`http://127.0.0.1:${String(stalledServer.port)}`)};`,
        `const exampleOrigin = ${JSON.stringify(exampleOrigin)};`,
        `const parsed = RedactedSession.parse(${JSON.stringify(syntheticCookie)});`,
        `if (!parsed.ok) throw new Error(parsed.reason);`,
        `const fetchFn = (input: string, init?: RequestInit) => fetch(input.startsWith(exampleOrigin) ? loopbackOrigin + input.slice(exampleOrigin.length) : input, init);`,
        `const { contract, setup } = buildCli({`,
        `  configFolder: { ok: true, value: ${JSON.stringify(configDir)} },`,
        `  stateFolder: { ok: true, value: ${JSON.stringify(join(workspace, "state"))} },`,
        `  sessionAdapter: { read: () => Promise.resolve(parsed.value), write: () => Promise.resolve(true) },`,
        `  probeSession: portalSessionProbe(fetchFn),`,
        `  portal: portalAdapter({ fetchFn, timeoutMilliseconds: 150 }),`,
        `  readStdin: () => Promise.resolve(""),`,
        `});`,
        `await runProcess(contract, setup)(["alert", "list", "--json"]);`,
      ].join("\n"),
      "utf8",
    );

    const startedAt = Date.now();
    const child = Bun.spawnSync(
      [process.execPath, "--no-env-file", "run", harnessPath],
      {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(
      child.exitCode,
      `${child.stderr.toString()}${child.stdout.toString()}`,
    ).toBe(75);
    expect(elapsedMs).toBeLessThan(4_000);
    const parsed: unknown = JSON.parse(child.stdout.toString());
    expect(parsed).toMatchObject({
      result: {
        commandIdentity: "compass.alert.list",
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        exitCode: 75,
      },
    });
  });

  test("refuses malformed JSON and invalid payload IDs as TRANSIENT_COMPASS_PORTAL_UNAVAILABLE", async () => {
    const malformed = setupAlertCli({
      portalJson: browserConfig,
      handler: () => new Response("not-json{", { status: 200 }),
    });
    const malformedResult = await runEnvelope(malformed.cli, alertListJson);
    expect(malformedResult).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
    });

    const invalidId = setupAlertCli({
      portalJson: browserConfig,
      handler: () =>
        Response.json({ d: [{ id: -5, title: "Bad ID" }] }, { status: 200 }),
    });
    const invalidIdResult = await runEnvelope(invalidId.cli, alertListJson);
    expect(invalidIdResult).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
    });

    const missingTitle = setupAlertCli({
      portalJson: browserConfig,
      handler: () =>
        Response.json({ d: [{ id: 73, title: "   " }] }, { status: 200 }),
    });
    const missingTitleResult = await runEnvelope(
      missingTitle.cli,
      alertListJson,
    );
    expect(missingTitleResult).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
    });
  });

  test("redacts reflected Session cookie in 200 OK Alert fields", async () => {
    const { cli } = setupAlertCli({
      portalJson: browserConfig,
      handler: () =>
        Response.json(
          {
            d: [
              {
                id: 74,
                title: `Notice ${syntheticCookie}`,
                body: `<p>Detail ${syntheticCookie}</p>`,
                isWarning: false,
                dismissible: true,
                linkText: `Open ${syntheticCookie}`,
                linkUrl: `/Alert/?c=${syntheticCookie}`,
              },
            ],
          },
          { status: 200 },
        ),
    });
    const envelope = await runFullEnvelope(cli, ["alert", "list", "--json"]);
    expect(envelope.result).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_UNCHANGED",
      data: {
        alerts: [
          {
            alertId: 74,
            title: "Notice [REDACTED]",
            bodyText: "Detail [REDACTED]",
            bodyHtml: "<p>Detail [REDACTED]</p>",
            linkText: "Open [REDACTED]",
            linkUrl: "/Alert/?c=[REDACTED]",
          },
        ],
      },
    });
    expect(JSON.stringify(envelope)).not.toContain(syntheticCookie);
  });

  test("aborts mid-body 200 OK stream stalls as TRANSIENT_COMPASS_PORTAL_UNAVAILABLE", async () => {
    const stalled = setupAlertCli({
      portalJson: browserConfig,
      timeoutMilliseconds: 80,
      handler: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"d":[]}'));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const stalledResult = await runFullEnvelope(stalled.cli, [
      "alert",
      "list",
      "--json",
    ]);
    expect(stalledResult.result).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
    });
    expect(stalledResult.message).toContain("timed out");
  });

  test("preserves malformed numeric entities and paginates past pinned old priority items", async () => {
    const { readFeedText } = await import("../src/portal-window.ts");
    expect(readFeedText("&#39abc; &#x27zz; &#0; &#55296; &#39;")).toBe(
      "&#39abc; &#x27zz; &#0; &#55296; '",
    );
    const pages = [
      [
        {
          feedItemId: 901,
          title: "Pinned 2027 Calendar",
          itemContent: "<p>Pinned</p>",
          createdTimestamp: "2026-10-08T04:00:00Z",
          isPriority: true,
        },
        {
          feedItemId: 902,
          title: "Newer Notice",
          itemContent: "<p>After until</p>",
          createdTimestamp: "2026-12-09T00:00:00Z",
          isPriority: false,
        },
      ],
      [
        {
          feedItemId: 903,
          title: "Page 2 Match",
          itemContent: "<p>Inside window</p>",
          createdTimestamp: "2026-12-05T00:00:00Z",
          isPriority: false,
        },
      ],
    ];
    const fixture = setupAlertCli({
      portalJson: browserConfig,
      handler: async (request) => {
        const body: unknown = JSON.parse(await request.text());
        const start: unknown =
          typeof body === "object" && body !== null
            ? Reflect.get(body, "start")
            : 0;
        const page = start === 0 ? (pages[0] ?? []) : (pages[1] ?? []);
        return Response.json({ d: page });
      },
    });
    const out = await runEnvelope(fixture.cli, [
      "feed",
      "list",
      "--since",
      "2026-12-01T00:00:00Z",
      "--until",
      "2026-12-08T00:00:00Z",
      "--json",
    ]);
    expect(out).toMatchObject({
      exitCode: 0,
      data: { count: 1, items: [{ feedItemId: 903 }] },
    });
  });
});
