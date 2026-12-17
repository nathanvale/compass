import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { attachmentAdapter } from "../src/portal/attachment-adapter.ts";
import { buildCli } from "../src/commands.ts";
import { checkPortalState } from "../src/portal/rules.ts";
import { portalAdapter } from "../src/portal/adapter.ts";
import { PortalOrigin, RedactedSession } from "../src/portal/rules.ts";
import type { CredentialRefreshAdapter } from "../src/session/adapter.ts";
import { portalSessionProbe } from "../src/session/adapter.ts";
import { sourceLocatorAdapter } from "../src/commands/source-locator-adapter.ts";
import {
  createMemorySessionAdapter,
  exampleOrigin,
  refreshedCookie,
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

function parseTestOrigin(): PortalOrigin {
  const parsed = PortalOrigin.parse(exampleOrigin);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

function parseTestSession(raw = syntheticCookie): RedactedSession {
  const parsed = RedactedSession.parse(raw);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

function makeTrackedResponse(options: {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyText?: string;
}): { readonly response: Response; readonly wasCancelled: () => boolean } {
  let cancelled = false;
  const encoder = new TextEncoder();
  const payload = encoder.encode(options.bodyText ?? "<html>blocked</html>");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload);
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(stream, {
    status: options.status,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  });
  return { response, wasCancelled: () => cancelled };
}

function expectedMatrixKind(
  status: number,
  cfMitigated: string | null,
): "ok" | "challenged" | "expired" | "unavailable" {
  if (
    cfMitigated !== null &&
    cfMitigated.trim().toLowerCase() === "challenge"
  ) {
    return "challenged";
  }
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    return "expired";
  }
  if (status >= 200 && status < 300) return "ok";
  return "unavailable";
}

function assertChallengedEnvelope(
  envelope: Awaited<ReturnType<typeof runFullEnvelope>>,
  expectedCommandIdentity: string,
  secretCookie: string,
): void {
  expect(envelope.result).toMatchObject({
    commandIdentity: expectedCommandIdentity,
    causeCode: "DOMAIN_COMPASS_PORTAL_CHALLENGED",
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    handoff: {
      owner: "human",
    },
  });
  expect(envelope.message).toContain("Repair:");
  expect(envelope.message.toLowerCase()).toContain("mail");
  expect(envelope.message.toLowerCase()).toContain("capture");
  expect(envelope.message).not.toContain("session import");
  expect(envelope.message).not.toContain("session refresh");
  expect(JSON.stringify(envelope)).not.toContain(secretCookie);
}

describe("Portal challenge classification and exhaustive CLI wiring", () => {
  test("checkPortalState classifies status x cf-mitigated matrix and cancels unread body on non-ok", async () => {
    const session = parseTestSession();
    const statuses = [200, 302, 401, 403, 429, 503] as const;
    const headerVariants: readonly (string | null)[] = [
      "challenge",
      " Challenge ",
      "CHALLENGE",
      null,
      "other",
    ];

    for (const status of statuses) {
      for (const cfMitigated of headerVariants) {
        const headers: Record<string, string> = {};
        if (cfMitigated !== null) headers["cf-mitigated"] = cfMitigated;
        const { response, wasCancelled } = makeTrackedResponse({
          status,
          headers,
          bodyText: `body-${String(status)}`,
        });
        const actual = await checkPortalState(response, session);
        const expected = expectedMatrixKind(status, cfMitigated);
        if (expected === "ok") {
          expect(actual).toEqual({ ok: true });
          expect(wasCancelled()).toBe(false);
          await response.body?.cancel();
        } else {
          expect(actual.ok).toBe(false);
          if (!actual.ok) {
            expect(actual.outcome.kind).toBe(expected);
          }
          expect(wasCancelled()).toBe(true);
        }
      }
    }
  });

  test("preserves Story 2 negative controls: Cloudflare-proxied 403 HTML without cf-mitigated, 403 JSON, and 401 remain expired", async () => {
    const session = parseTestSession();
    const origin = parseTestOrigin();
    const controls: readonly {
      readonly label: string;
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyText: string;
    }[] = [
      {
        label: "cloudflare-proxied 403 HTML without cf-mitigated",
        status: 403,
        headers: {
          server: "cloudflare",
          "content-type": "text/html; charset=utf-8",
        },
        bodyText: "<html><body>403 Forbidden</body></html>",
      },
      {
        label: "403 application/json without cf-mitigated",
        status: 403,
        headers: {
          "content-type": "application/json",
        },
        bodyText: JSON.stringify({ error: "forbidden" }),
      },
      {
        label: "401 unauthorized without cf-mitigated",
        status: 401,
        headers: {
          "content-type": "text/plain",
        },
        bodyText: "Unauthorized",
      },
    ];

    for (const control of controls) {
      const tracked = makeTrackedResponse({
        status: control.status,
        headers: control.headers,
        bodyText: control.bodyText,
      });
      const checked = await checkPortalState(tracked.response, session);
      expect(checked, control.label).toEqual({
        ok: false,
        outcome: { kind: "expired" },
      });
      expect(tracked.wasCancelled(), control.label).toBe(true);

      const probeTracked = makeTrackedResponse({
        status: control.status,
        headers: control.headers,
        bodyText: control.bodyText,
      });
      const probe = portalSessionProbe(() =>
        Promise.resolve(probeTracked.response),
      );
      const probed = await probe(origin, session, new AbortController().signal);
      expect(probed, control.label).toEqual({ kind: "expired" });
      expect(probeTracked.wasCancelled(), control.label).toBe(true);
    }
  });

  test("portalSessionProbe delegates to checkPortalState and returns challenged on cf-mitigated: challenge across statuses", async () => {
    const origin = parseTestOrigin();
    const session = parseTestSession();

    for (const status of [200, 403, 429, 503] as const) {
      const tracked = makeTrackedResponse({
        status,
        headers: { "cf-mitigated": " Challenge " },
        bodyText: "<html>Just a moment...</html>",
      });
      const probe = portalSessionProbe(() => Promise.resolve(tracked.response));
      const probed = await probe(origin, session, new AbortController().signal);
      expect(probed).toEqual({ kind: "challenged" });
      expect(tracked.wasCancelled()).toBe(true);
    }

    const okTracked = makeTrackedResponse({
      status: 200,
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({ ok: true }),
    });
    const okProbe = portalSessionProbe(() =>
      Promise.resolve(okTracked.response),
    );
    expect(
      await okProbe(origin, session, new AbortController().signal),
    ).toEqual({ kind: "valid" });
    expect(okTracked.wasCancelled()).toBe(true);
  });

  test("every Portal CLI command refuses with DOMAIN_COMPASS_PORTAL_CHALLENGED across 200, 403, 429, and 503 without leaking cookies", async () => {
    const root = createTempFolder("compass-29-cli-");
    const configDir = writeSecureConfig(
      root,
      {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "parent-portal",
        refreshMode: "touch-id",
      },
      {
        "parent-portal": "op://fixture-vault/fixture-item/cookie",
      },
    );
    const sessionAdapter = createMemorySessionAdapter();
    let currentStatus = 403;
    const loopbackFetch = startLoopbackPortal(servers, (request) => {
      const cookie = request.headers.get("cookie") ?? "";
      return new Response(`<html>Challenge echo ${cookie}</html>`, {
        status: currentStatus,
        headers: {
          "cf-mitigated": "challenge",
          server: "cloudflare",
          "content-type": "text/html; charset=utf-8",
          "x-echo-cookie": cookie,
        },
      });
    });

    const fakeOnePassword: CredentialRefreshAdapter = () => {
      const parsed = RedactedSession.parse(refreshedCookie);
      return Promise.resolve(
        parsed.ok
          ? { ok: true, session: parsed.value }
          : { ok: false, reason: parsed.reason },
      );
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      sessionAdapter,
      refreshAdapter: fakeOnePassword,
      probeSession: portalSessionProbe(loopbackFetch),
      portal: portalAdapter({ fetchFn: loopbackFetch }),
      attachments: attachmentAdapter({ fetchFn: loopbackFetch }),
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });

    const imported = await runFullEnvelope(cli, [
      "session",
      "import",
      "--file",
      join(root, "cookie.txt"),
      "--json",
    ]);
    expect(imported.result.causeCode).toBe("SUCCESS_COMPLETED");

    for (const status of [200, 403, 429, 503] as const) {
      currentStatus = status;

      const commands: readonly {
        readonly argv: readonly string[];
        readonly identity: string;
        readonly secret: string;
      }[] = [
        {
          argv: ["session", "status", "--json"],
          identity: "compass.session.status",
          secret: syntheticCookie,
        },
        {
          argv: ["session", "refresh", "--json"],
          identity: "compass.session.refresh",
          secret: refreshedCookie,
        },
        {
          argv: ["feed", "list", "--json"],
          identity: "compass.feed.list",
          secret: syntheticCookie,
        },
        {
          argv: [
            "feed",
            "download",
            "--out-dir",
            join(root, `feed-dl-${String(status)}`),
            "--json",
          ],
          identity: "compass.feed.download",
          secret: syntheticCookie,
        },
        {
          argv: [
            "feed",
            "export",
            "--since",
            "2026-12-01T00:00:00Z",
            "--until",
            "2026-12-15T00:00:00Z",
            "--record",
            "rec-school-1",
            "--out-dir",
            join(root, `export-out-${String(status)}`),
            "--batch-out",
            join(root, `batch-${String(status)}.json`),
            "--json",
          ],
          identity: "compass.feed.export",
          secret: syntheticCookie,
        },
        {
          argv: ["alert", "list", "--json"],
          identity: "compass.alert.list",
          secret: syntheticCookie,
        },
        {
          argv: [
            "attachment",
            "download",
            "--attachment-id",
            "501",
            "--path",
            "/Services/FileDownload/FileRequestHandler?file=501",
            "--out-dir",
            join(root, `att-dl-${String(status)}`),
            "--json",
          ],
          identity: "compass.attachment.download",
          secret: syntheticCookie,
        },
      ];

      for (const entry of commands) {
        const envelope = await runFullEnvelope(cli, entry.argv);
        assertChallengedEnvelope(envelope, entry.identity, entry.secret);
        if (entry.identity === "compass.session.refresh") {
          expect(envelope.message).not.toContain("1Password");
        }
      }
    }
  });

  test("session status refuses with DOMAIN_COMPASS_PORTAL_CHALLENGED for browser-cookie-only config and feed download records challenged attachment cause", async () => {
    const root = createTempFolder("compass-29-extra-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const sessionAdapter = createMemorySessionAdapter();
    const loopbackFetch = startLoopbackPortal(servers, (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/Services/Feed.svc/GetFeedItems") {
        return Response.json({
          d: {
            total: 1,
            data: [
              {
                id: 101,
                title: "School Notice",
                itemContent: "<p>See attached</p>",
                createdTimestamp: "2026-12-10T09:00:00Z",
                createdUserName: "School Office",
                attachments: [
                  {
                    id: 501,
                    name: "note.pdf",
                    path: "/Services/FileDownload/FileRequestHandler?file=501",
                    type: 2,
                  },
                ],
              },
            ],
          },
        });
      }
      return new Response("<html>Just a moment...</html>", {
        status: 403,
        headers: { "cf-mitigated": "challenge" },
      });
    });

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      sessionAdapter,
      probeSession: portalSessionProbe(loopbackFetch),
      portal: portalAdapter({ fetchFn: loopbackFetch }),
      attachments: attachmentAdapter({ fetchFn: loopbackFetch }),
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });

    const imported = await runFullEnvelope(cli, [
      "session",
      "import",
      "--file",
      join(root, "cookie.txt"),
      "--json",
    ]);
    expect(imported.result.causeCode).toBe("SUCCESS_COMPLETED");

    const browserOnlyStatus = await runFullEnvelope(cli, [
      "session",
      "status",
      "--json",
    ]);
    assertChallengedEnvelope(
      browserOnlyStatus,
      "compass.session.status",
      syntheticCookie,
    );

    const feedDownload = await runFullEnvelope(cli, [
      "feed",
      "download",
      "--out-dir",
      join(root, "feed-dl-att-challenged"),
      "--json",
    ]);
    expect(feedDownload.result).toMatchObject({
      commandIdentity: "compass.feed.download",
      causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
      exitCode: 3,
    });
    expect(feedDownload.message).toContain("DOMAIN_COMPASS_PORTAL_CHALLENGED");
    expect(JSON.stringify(feedDownload)).not.toContain(syntheticCookie);
  });

  test("sourceLocatorAdapter maps challenged Portal feed responses to unavailable", async () => {
    const root = createTempFolder("compass-29-locator-");
    const challengedFetch = startLoopbackPortal(
      servers,
      () =>
        new Response("<html>Just a moment</html>", {
          status: 403,
          headers: { "cf-mitigated": "challenge" },
        }),
    );
    const resolver = sourceLocatorAdapter({
      portal: portalAdapter({ fetchFn: challengedFetch }),
      origin: parseTestOrigin(),
      session: parseTestSession(),
      outputFolder: join(root, "archive"),
    });
    expect(await resolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
  });
});
