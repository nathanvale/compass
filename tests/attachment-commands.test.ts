import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { attachmentAdapter } from "../src/attachment-adapter.ts";
import { buildCli } from "../src/commands.ts";
import { portalAdapter } from "../src/portal-adapter.ts";
import { RedactedSession } from "../src/rules.ts";
import { portalSessionProbe } from "../src/session-adapter.ts";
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

function setupAttachmentCli(options: {
  readonly handler: (request: Request) => Response | Promise<Response>;
  readonly maxAttachmentBytes?: number;
  readonly timeoutMilliseconds?: number;
}) {
  const root = createTempFolder("compass-attach-");
  const configDir = writeSecureConfig(root, browserConfig);
  const stateDir = join(root, "state");
  const outDir = join(root, "downloads");
  const session = RedactedSession.parse(syntheticCookie);
  if (!session.ok) throw new Error("Invalid synthetic cookie.");
  const loopbackFetch = startLoopbackPortal(servers, options.handler);
  const cli = buildCli({
    configFolder: { ok: true, value: configDir },
    stateFolder: { ok: true, value: stateDir },
    sessionAdapter: {
      read: () => Promise.resolve(session.value),
      write: () => Promise.resolve(true),
    },
    probeSession: portalSessionProbe(loopbackFetch),
    portal: portalAdapter({
      fetchFn: loopbackFetch,
      timeoutMilliseconds: options.timeoutMilliseconds ?? 5_000,
    }),
    attachments: attachmentAdapter({
      fetchFn: loopbackFetch,
      timeoutMilliseconds: options.timeoutMilliseconds ?? 5_000,
      ...(options.maxAttachmentBytes === undefined
        ? {}
        : { maxAttachmentBytes: options.maxAttachmentBytes }),
    }),
    readStdin: () => Promise.resolve(""),
  });
  return { root, configDir, stateDir, outDir, cli };
}

function downloadArgs(
  outDir: string,
  path: string = sampleDownloadPath,
  extra: readonly string[] = [],
): readonly string[] {
  return [
    "attachment",
    "download",
    "--attachment-id",
    "501",
    "--path",
    path,
    "--out-dir",
    outDir,
    ...extra,
    "--json",
  ];
}

describe("compass attachment download", () => {
  test("downloads atomically on first run and returns already-present with 0 HTTP calls on second run", async () => {
    const payload = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e]);
    let requestCount = 0;
    const { outDir, cli } = setupAttachmentCli({
      handler: (request) => {
        requestCount += 1;
        expect(request.headers.get("cookie")).toBe(syntheticCookie);
        return new Response(payload, { status: 200 });
      },
    });

    const args = downloadArgs(outDir, sampleDownloadPath, [
      "--name",
      "Permission Slip.pdf",
    ]);

    const first = await runFullEnvelope(cli, args);
    const expectedPath = join(outDir, "501-Permission-Slip.pdf");
    expect(first.result).toMatchObject({
      exitCode: 0,
      outcome: "success",
      causeCode: "SUCCESS_COMPLETED",
      data: {
        status: "downloaded",
        locator: "compass:v1:attachment:501",
        attachmentId: 501,
        outputPath: expectedPath,
        sizeBytes: payload.byteLength,
      },
    });
    expect(new Uint8Array(readFileSync(expectedPath))).toEqual(payload);
    expect(requestCount).toBe(1);

    const second = await runFullEnvelope(cli, args);
    expect(second.result).toMatchObject({
      exitCode: 0,
      outcome: "success",
      causeCode: "SUCCESS_COMPLETED",
      data: {
        status: "already-present",
        locator: "compass:v1:attachment:501",
        attachmentId: 501,
        outputPath: expectedPath,
      },
    });
    expect(requestCount).toBe(1);
    expect(new Uint8Array(readFileSync(expectedPath))).toEqual(payload);
  });

  test("refuses unsafe Download paths and symlinks with DOMAIN_COMPASS_PATH_REFUSED and 0 HTTP calls", async () => {
    let requestCount = 0;
    const { root, outDir, cli } = setupAttachmentCli({
      handler: () => {
        requestCount += 1;
        return new Response("ok", { status: 200 });
      },
    });

    const badPaths = [
      "/Services/FileDownload/../secret.pdf",
      "/Services/FileDownload/file#fragment",
      "/Services/FileDownload/%2e%2e/secret.pdf",
      "https://evil.example/Services/FileDownload/file?id=1",
      "/Services/Other/FileRequestHandler?file=1",
    ];
    for (const badPath of badPaths) {
      const env = await runFullEnvelope(cli, downloadArgs(outDir, badPath));
      expect(env.result).toMatchObject({
        exitCode: 3,
        causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      });
      expect(env.message).toContain("Repair:");
    }

    const realFolder = join(root, "real-folder");
    mkdirSync(realFolder, { recursive: true });
    const symlinkFolder = join(root, "symlink-folder");
    symlinkSync(realFolder, symlinkFolder);
    const symlinkDirResult = await runFullEnvelope(
      cli,
      downloadArgs(symlinkFolder),
    );
    expect(symlinkDirResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
    });

    const realTarget = join(root, "real-file.txt");
    writeFileSync(realTarget, "existing");
    mkdirSync(outDir, { recursive: true });
    symlinkSync(realTarget, join(outDir, "501-attachment"));
    const symlinkFileResult = await runFullEnvelope(cli, downloadArgs(outDir));
    expect(symlinkFileResult.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
    });
    expect(requestCount).toBe(0);
  });

  test("aborts oversized stream cleanly leaving 0 partial or temp files on disk", async () => {
    const { outDir, cli } = setupAttachmentCli({
      maxAttachmentBytes: 1024,
      handler: () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(600).fill(0x41));
            controller.enqueue(new Uint8Array(600).fill(0x42));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    const env = await runFullEnvelope(
      cli,
      downloadArgs(outDir, sampleDownloadPath, ["--name", "huge.bin"]),
    );
    expect(env.result).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      retryable: true,
    });
    expect(env.message).toContain("50 MiB");
    expect(env.message).toContain("Repair:");
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([]);
  });

  test("redacts reflected Session cookie on hostile 401 and 500 responses", async () => {
    const hostile401 = setupAttachmentCli({
      handler: () => new Response(`Denied ${syntheticCookie}`, { status: 401 }),
    });
    const res401 = await runFullEnvelope(
      hostile401.cli,
      downloadArgs(hostile401.outDir),
    );
    expect(res401.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT",
    });
    expect(JSON.stringify(res401)).not.toContain(syntheticCookie);

    const hostile500 = setupAttachmentCli({
      handler: () => new Response(`Error ${syntheticCookie}`, { status: 500 }),
    });
    const res500 = await runFullEnvelope(
      hostile500.cli,
      downloadArgs(hostile500.outDir),
    );
    expect(res500.result).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
    });
    expect(JSON.stringify(res500)).not.toContain(syntheticCookie);
  });
});

describe("compass feed download", () => {
  test("downloads sequentially into <out-dir>/<feedItemId>/ and skips as already-present on rerun", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let attachmentRequests = 0;
    const { outDir, cli } = setupAttachmentCli({
      handler: async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/Services/Feed.svc/GetFeedItems") {
          return Response.json({
            d: {
              total: 1,
              data: [
                {
                  id: 103,
                  title: "Swim Carnival",
                  content: "<p>Bring towel.</p>",
                  createdTimestamp: "2026-12-04T09:30:00Z",
                  attachments: [
                    {
                      id: 501,
                      name: "Permission Slip.pdf",
                      path: "/Services/FileDownload/FileRequestHandler?file=501",
                      type: 2,
                    },
                    {
                      id: 502,
                      name: "Pool Map.png",
                      path: "/Services/FileDownload/FileRequestHandler?file=502",
                      type: 1,
                    },
                  ],
                },
              ],
            },
          });
        }
        attachmentRequests += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const fileId = new URL(request.url).searchParams.get("file") ?? "";
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        let released = false;
        const release = (): void => {
          if (!released) {
            released = true;
            inFlight -= 1;
          }
        };
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode("bytes-for-"));
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
            controller.enqueue(encoder.encode(fileId));
            controller.close();
            release();
          },
          cancel() {
            release();
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    const first = await runFullEnvelope(cli, [
      "feed",
      "download",
      "--out-dir",
      outDir,
      "--json",
    ]);
    const path501 = join(outDir, "103", "501-Permission-Slip.pdf");
    const path502 = join(outDir, "103", "502-Pool-Map.png");
    expect(first.result).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
      data: {
        count: 1,
        downloadedCount: 2,
        alreadyPresentCount: 0,
        items: [
          {
            feedItemId: 103,
            attachments: [
              {
                attachmentId: 501,
                download: { state: "downloaded", outputPath: path501 },
              },
              {
                attachmentId: 502,
                download: { state: "downloaded", outputPath: path502 },
              },
            ],
          },
        ],
      },
    });
    expect(maxInFlight).toBe(1);
    expect(attachmentRequests).toBe(2);
    expect(readFileSync(path501, "utf8")).toBe("bytes-for-501");
    expect(readFileSync(path502, "utf8")).toBe("bytes-for-502");

    const second = await runFullEnvelope(cli, [
      "feed",
      "download",
      "--out-dir",
      outDir,
      "--json",
    ]);
    expect(second.result).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
      data: {
        count: 1,
        downloadedCount: 0,
        alreadyPresentCount: 2,
        items: [
          {
            feedItemId: 103,
            attachments: [
              {
                attachmentId: 501,
                download: { state: "already-present", outputPath: path501 },
              },
              {
                attachmentId: 502,
                download: { state: "already-present", outputPath: path502 },
              },
            ],
          },
        ],
      },
    });
    expect(attachmentRequests).toBe(2);
  });

  test("continues past a failing attachment, returns DOMAIN_COMPASS_PARTIAL_DOWNLOAD, and heals on retry", async () => {
    let failFirst = true;
    const requestedFiles: string[] = [];
    const { outDir, cli } = setupAttachmentCli({
      handler: (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/Services/Feed.svc/GetFeedItems") {
          return Response.json({
            d: {
              total: 1,
              data: [
                {
                  id: 104,
                  title: "Excursion",
                  content: "<p>Forms attached.</p>",
                  createdTimestamp: "2026-12-04T09:30:00Z",
                  attachments: [
                    {
                      id: 601,
                      name: "Consent.pdf",
                      path: "/Services/FileDownload/FileRequestHandler?file=601",
                      type: 2,
                    },
                    {
                      id: 602,
                      name: "Map.png",
                      path: "/Services/FileDownload/FileRequestHandler?file=602",
                      type: 1,
                    },
                  ],
                },
              ],
            },
          });
        }
        const fileId = url.searchParams.get("file") ?? "";
        requestedFiles.push(fileId);
        if (fileId === "601" && failFirst) {
          return new Response("upstream error", { status: 500 });
        }
        return new Response(`content-${fileId}`, { status: 200 });
      },
    });

    const partial = await runFullEnvelope(cli, [
      "feed",
      "download",
      "--out-dir",
      outDir,
      "--json",
    ]);
    expect(partial.result).toMatchObject({
      exitCode: 3,
      outcome: "failed",
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
    });
    expect(partial.message).toContain("601");
    expect(partial.message).toContain("Repair:");
    expect(existsSync(join(outDir, "104", "601-Consent.pdf"))).toBe(false);
    expect(readFileSync(join(outDir, "104", "602-Map.png"), "utf8")).toBe(
      "content-602",
    );

    failFirst = false;
    requestedFiles.length = 0;
    const recovered = await runFullEnvelope(cli, [
      "feed",
      "download",
      "--out-dir",
      outDir,
      "--json",
    ]);
    expect(recovered.result).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
      data: {
        downloadedCount: 1,
        alreadyPresentCount: 1,
      },
    });
    expect(requestedFiles).toEqual(["601"]);
    expect(readFileSync(join(outDir, "104", "601-Consent.pdf"), "utf8")).toBe(
      "content-601",
    );
  });
});
