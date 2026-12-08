import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { contractFor } from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import { stateAddon } from "agent-cli-kernel/addons/state";
import { attachmentAdapter } from "../src/attachment-adapter.ts";
import { buildCli } from "../src/commands.ts";
import { buildFeedDownloadCommand } from "../src/feed-download.ts";
import { portalAdapter } from "../src/portal-adapter.ts";
import { portalRefusalMap } from "../src/portal-refusal.ts";
import { buildSessionCommands } from "../src/session-commands.ts";
import { buildSessionRefreshCommands } from "../src/session-refresh.ts";
import {
  AttachmentId,
  DownloadPath,
  PortalOrigin,
  RedactedSession,
} from "../src/rules.ts";
import {
  credentialRefreshAdapter,
  portalSessionProbe,
} from "../src/session-adapter.ts";
import {
  exampleOrigin,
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
const sampleDownloadPath =
  "/Services/FileDownload/FileRequestHandler?FileDownloadType=2&file=501";
const tempFolders: string[] = [];
const restorePermissions: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.stop(true);
  }
  while (restorePermissions.length > 0) {
    const folder = restorePermissions.pop();
    if (folder !== undefined && existsSync(folder)) {
      chmodSync(folder, 0o700);
    }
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

function parseFixtureInputs() {
  const origin = PortalOrigin.parse(exampleOrigin);
  const session = RedactedSession.parse(syntheticCookie);
  const attachmentId = AttachmentId.parse(501);
  const downloadPath = DownloadPath.parse(sampleDownloadPath);
  if (!origin.ok || !session.ok || !attachmentId.ok || !downloadPath.ok) {
    throw new Error("Invalid fixture inputs.");
  }
  return {
    origin: origin.value,
    session: session.value,
    attachmentId: attachmentId.value,
    downloadPath: downloadPath.value,
  };
}

describe("attachment adapter hardening", () => {
  test("does not clobber a regular file created concurrently during streaming and returns already-present", async () => {
    const root = createTempFolder("compass-noclobber-");
    const outDir = join(root, "downloads");
    mkdirSync(outDir, { recursive: true });
    const targetPath = join(outDir, "501-report.pdf");
    const inputs = parseFixtureInputs();

    const adapter = attachmentAdapter({
      fetchFn: () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            writeFileSync(targetPath, "original-bytes");
            controller.enqueue(new TextEncoder().encode("new-bytes"));
            controller.close();
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      },
    });

    const outcome = await adapter.download({
      ...inputs,
      outputFolder: outDir,
      name: "report.pdf",
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({
      kind: "already-present",
      locator: "compass:v1:attachment:501",
      attachmentId: 501,
      outputPath: targetPath,
    });
    expect(readFileSync(targetPath, "utf8")).toBe("original-bytes");
    expect(readdirSync(outDir)).toEqual(["501-report.pdf"]);
  });

  test("refuses with path-refused when target becomes a symlink during streaming", async () => {
    const root = createTempFolder("compass-race-symlink-");
    const outDir = join(root, "downloads");
    mkdirSync(outDir, { recursive: true });
    const targetPath = join(outDir, "501-report.pdf");
    const realFile = join(root, "real.txt");
    writeFileSync(realFile, "untouched");
    const inputs = parseFixtureInputs();

    const adapter = attachmentAdapter({
      fetchFn: () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            symlinkSync(realFile, targetPath);
            controller.enqueue(new TextEncoder().encode("attacker-bytes"));
            controller.close();
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      },
    });

    const outcome = await adapter.download({
      ...inputs,
      outputFolder: outDir,
      name: "report.pdf",
      signal: new AbortController().signal,
    });

    expect(outcome.kind).toBe("path-refused");
    expect(readFileSync(realFile, "utf8")).toBe("untouched");
    expect(readdirSync(outDir)).toEqual(["501-report.pdf"]);
  });

  test("distinguishes local disk write failure from Portal unreachable and cancels unread body", async () => {
    const root = createTempFolder("compass-disk-fail-");
    const outDir = join(root, "readonly-out");
    mkdirSync(outDir, { recursive: true });
    chmodSync(outDir, 0o500);
    restorePermissions.push(outDir);
    const inputs = parseFixtureInputs();
    let bodyCancelled = false;

    const adapter = attachmentAdapter({
      fetchFn: () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("payload"));
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      },
    });

    const outcome = await adapter.download({
      ...inputs,
      outputFolder: outDir,
      name: "report.pdf",
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({
      kind: "unavailable",
      reason: "Could not write Attachment to disk.",
    });
    expect(bodyCancelled).toBe(true);
  });

  test("cancels unread response body when output folder preparation fails after fetch", async () => {
    const root = createTempFolder("compass-folder-fail-");
    const outDir = join(root, "blocked-dir");
    const inputs = parseFixtureInputs();
    let bodyCancelled = false;

    const adapter = attachmentAdapter({
      fetchFn: () => {
        writeFileSync(outDir, "now-a-file");
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("payload"));
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      },
    });

    const outcome = await adapter.download({
      ...inputs,
      outputFolder: outDir,
      name: "report.pdf",
      signal: new AbortController().signal,
    });

    expect(outcome.kind).toBe("unavailable");
    if (outcome.kind === "unavailable") {
      expect(outcome.reason).not.toBe("Portal could not be reached.");
    }
    expect(bodyCancelled).toBe(true);
  });
});

describe("transaction confirmation and scope isolation", () => {
  test("refuses already-present when transaction confirmation fails", async () => {
    const root = createTempFolder("compass-unconfirmed-present-");
    const configDir = writeSecureConfig(root, browserConfig);
    const stateDir = join(root, "state");
    const outDir = join(root, "downloads");
    const session = RedactedSession.parse(syntheticCookie);
    if (!session.ok) throw new Error("Invalid synthetic cookie.");
    const loopbackFetch = startLoopbackPortal(
      servers,
      () => new Response("ok", { status: 200 }),
    );
    const missingOutputPath = join(outDir, "501-missing.pdf");
    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: {
        read: () => Promise.resolve(session.value),
        write: () => Promise.resolve(true),
      },
      probeSession: portalSessionProbe(loopbackFetch),
      portal: portalAdapter({ fetchFn: loopbackFetch }),
      attachments: {
        download: () =>
          Promise.resolve({
            kind: "already-present",
            locator: "compass:v1:attachment:501",
            attachmentId: 501,
            outputPath: missingOutputPath,
          }),
      },
      readStdin: () => Promise.resolve(""),
    });

    const env = await runFullEnvelope(cli, [
      "attachment",
      "download",
      "--attachment-id",
      "501",
      "--path",
      sampleDownloadPath,
      "--out-dir",
      outDir,
      "--name",
      "missing.pdf",
      "--json",
    ]);
    expect(env.result).toMatchObject({
      exitCode: 3,
      outcome: "failed",
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
    });
  });

  test("unresolved feed download in folder A does not block or get superseded by attachment download in folder B", async () => {
    const root = createTempFolder("compass-scope-isolation-");
    const configDir = writeSecureConfig(root, browserConfig);
    const stateDir = join(root, "state");
    const folderA = join(root, "folder-a");
    const folderB = join(root, "folder-b");
    const session = RedactedSession.parse(syntheticCookie);
    if (!session.ok) throw new Error("Invalid synthetic cookie.");
    const loopbackFetch = startLoopbackPortal(servers, (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/Services/Feed.svc/GetFeedItems") {
        return Response.json({
          d: {
            total: 1,
            data: [
              {
                id: 105,
                title: "Camp",
                content: "<p>Notes.</p>",
                createdTimestamp: "2026-12-04T09:30:00Z",
                attachments: [
                  {
                    id: 701,
                    name: "Broken.pdf",
                    path: "/Services/FileDownload/FileRequestHandler?file=701",
                    type: 2,
                  },
                ],
              },
            ],
          },
        });
      }
      if (url.searchParams.get("file") === "701") {
        return new Response("upstream error", { status: 500 });
      }
      return new Response("ok-bytes", { status: 200 });
    });

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: {
        read: () => Promise.resolve(session.value),
        write: () => Promise.resolve(true),
      },
      probeSession: portalSessionProbe(loopbackFetch),
      portal: portalAdapter({ fetchFn: loopbackFetch }),
      attachments: attachmentAdapter({ fetchFn: loopbackFetch }),
      readStdin: () => Promise.resolve(""),
    });

    const partial = await runFullEnvelope(cli, [
      "feed",
      "download",
      "--out-dir",
      folderA,
      "--json",
    ]);
    expect(partial.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
    });

    const unrelated = await runFullEnvelope(cli, [
      "attachment",
      "download",
      "--attachment-id",
      "501",
      "--path",
      sampleDownloadPath,
      "--out-dir",
      folderB,
      "--name",
      "Other.pdf",
      "--json",
    ]);
    expect(unrelated.result).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
    });

    const pending = await runFullEnvelope(cli, ["pending", "--json"]);
    expect(JSON.stringify(pending)).toContain("compass.feed.download");
  });

  test("refuses feed download when transactionState is not completed", async () => {
    const root = createTempFolder("compass-feed-unconfirmed-");
    const configDir = writeSecureConfig(root, browserConfig);
    const stateDir = join(root, "state");
    const outDir = join(root, "downloads");
    const session = RedactedSession.parse(syntheticCookie);
    if (!session.ok) throw new Error("Invalid synthetic cookie.");
    const loopbackFetch = startLoopbackPortal(servers, (request) => {
      if (new URL(request.url).pathname === "/Services/Feed.svc/GetFeedItems") {
        return Response.json({ d: { total: 0, data: [] } });
      }
      return new Response("ok", { status: 200 });
    });
    const baseState = stateAddon({
      root: stateDir,
      report: "compass.pending",
    });
    const unconfirmedState: ReturnType<typeof stateAddon> = {
      ...baseState,
      transaction: (token, declaration, body) =>
        baseState.transaction(token, declaration, (transaction, second) =>
          body(
            {
              ...transaction,
              record: (effect, perform) =>
                transaction.record(effect, perform, () =>
                  Promise.resolve(false),
                ),
            },
            second,
          ),
        ),
    };
    const feedDownload = buildFeedDownloadCommand({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: {
        read: () => Promise.resolve(session.value),
        write: () => Promise.resolve(true),
      },
      portal: portalAdapter({ fetchFn: loopbackFetch }),
      attachments: attachmentAdapter({ fetchFn: loopbackFetch }),
      state: unconfirmedState,
    });
    const sessionAdapter = {
      read: () => Promise.resolve(session.value),
      write: () => Promise.resolve(true),
    };
    const [sessionStatus, sessionImport, pending] = buildSessionCommands({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter,
      probeSession: portalSessionProbe(loopbackFetch),
      readStdin: () => Promise.resolve(""),
      state: unconfirmedState,
    });
    const sessionRefresh = buildSessionRefreshCommands({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter,
      refreshAdapter: credentialRefreshAdapter(() => null),
      probeSession: portalSessionProbe(loopbackFetch),
      state: unconfirmedState,
    });
    const contract = contractFor({
      cli: "compass",
      commands: [
        sessionStatus,
        sessionImport,
        sessionRefresh,
        pending,
        feedDownload,
      ],
      causes: portalRefusalMap,
      state: unconfirmedState.descriptor,
      installedAddons: ["state", "programs"],
    });
    const env = await runFullEnvelope(
      {
        contract,
        setup: {
          addons: { programs: programsAddon() },
          emergencyRecord: unconfirmedState.emergencyRecord,
        },
      },
      ["feed", "download", "--out-dir", outDir, "--json"],
    );
    expect(env.result).toMatchObject({
      exitCode: 3,
      outcome: "failed",
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
    });
  });
});
