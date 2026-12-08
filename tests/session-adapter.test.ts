import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { buildCli } from "../src/commands.ts";
import { configFolderPath } from "../src/portal-config.ts";
import { RedactedSession } from "../src/rules.ts";
import type {
  CredentialRefreshAdapter,
  PortalRequest,
  SessionAdapter,
} from "../src/session-adapter.ts";
import {
  credentialRefreshAdapter,
  portalSessionProbe,
} from "../src/session-adapter.ts";
import { testFolder } from "./support/test-folder.ts";

const exampleOrigin = "https://example-vic.compass.education";
const syntheticCookie = "ASP.NET_SessionId=synthetic-secret-cookie-88421";
const refreshedCookie = "ASP.NET_SessionId=synthetic-refreshed-cookie-99204";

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

function writeSecureConfig(
  root: string,
  portalJson: unknown,
  credentialMap?: unknown,
): string {
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  chmodSync(configDir, 0o700);
  const portalPath = join(configDir, "portal.json");
  writeFileSync(portalPath, JSON.stringify(portalJson, null, 2), {
    mode: 0o600,
  });
  chmodSync(portalPath, 0o600);
  if (credentialMap !== undefined) {
    const mapPath = join(configDir, "1password.json");
    writeFileSync(mapPath, JSON.stringify(credentialMap, null, 2), {
      mode: 0o600,
    });
    chmodSync(mapPath, 0o600);
  }
  return configDir;
}

function createMemorySessionAdapter(options?: {
  readonly failReadBack?: boolean;
}): SessionAdapter {
  const stored = new Map<string, RedactedSession>();
  return {
    read(origin) {
      if (options?.failReadBack) return Promise.resolve(null);
      return Promise.resolve(stored.get(origin.value) ?? null);
    },
    write(origin, session) {
      stored.set(origin.value, session);
      return Promise.resolve(true);
    },
  };
}

function startLoopbackPortal(
  handler: (request: Request) => Response,
): PortalRequest {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  servers.push(server);
  const loopbackOrigin = `http://127.0.0.1:${String(server.port)}`;
  return (input: string, init?: RequestInit): Promise<Response> => {
    const rewritten = input.startsWith(exampleOrigin)
      ? `${loopbackOrigin}${input.slice(exampleOrigin.length)}`
      : input;
    return fetch(rewritten, init);
  };
}

async function runEnvelope(
  cli: ReturnType<typeof buildCli>,
  argv: readonly string[],
) {
  const ran = await runInProcess(cli.contract, cli.setup)(argv);
  if (ran.kind !== "envelope")
    throw new Error(`Expected envelope result, got ${ran.kind}.`);
  return ran.envelope.result;
}

describe("session import, status, and guards", () => {
  test("session import reads stdin into Keychain and session status succeeds against loopback portal", async () => {
    const root = createTempFolder("compass-session-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const sessionAdapter = createMemorySessionAdapter();
    const seenCookies: string[] = [];
    const loopbackFetch = startLoopbackPortal((request) => {
      seenCookies.push(request.headers.get("cookie") ?? "");
      return Response.json({ ok: true }, { status: 200 });
    });

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      sessionAdapter,
      probeSession: portalSessionProbe(loopbackFetch),
      readStdin: () => Promise.resolve(`${syntheticCookie}\n`),
    });

    const imported = await runEnvelope(cli, ["session", "import", "--json"]);
    expect(imported).toMatchObject({
      exitCode: 0,
      outcome: "success",
      causeCode: "SUCCESS_COMPLETED",
      data: { portalOrigin: exampleOrigin, stored: true },
    });
    expect(JSON.stringify(imported)).not.toContain(syntheticCookie);

    const status = await runEnvelope(cli, ["session", "status", "--json"]);
    expect(status).toMatchObject({
      exitCode: 0,
      outcome: "success",
      causeCode: "SUCCESS_UNCHANGED",
      data: {
        portalOrigin: exampleOrigin,
        mode: "browser-cookie-only",
        sessionPresent: true,
        valid: true,
      },
    });
    expect(seenCookies).toEqual([syntheticCookie]);
    expect(JSON.stringify(status)).not.toContain(syntheticCookie);
  });

  test("portal.json permission, folder permission, HTTPS origin, and relative COMPASS_CONFIG_DIR guards fail individually", async () => {
    const root = createTempFolder("compass-guards-");
    const sessionAdapter = createMemorySessionAdapter();
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );
    const probeSession = portalSessionProbe(loopbackFetch);

    const badFileModeDir = writeSecureConfig(join(root, "file-mode"), {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    chmodSync(join(badFileModeDir, "portal.json"), 0o644);
    const badFileCli = buildCli({
      configFolder: { ok: true, value: badFileModeDir },
      stateFolder: { ok: true, value: join(root, "state-1") },
      sessionAdapter,
      probeSession,
      readStdin: () => Promise.resolve(""),
    });
    expect(await runEnvelope(badFileCli, ["session", "status"])).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
    });

    const badFolderModeDir = writeSecureConfig(join(root, "folder-mode"), {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    chmodSync(badFolderModeDir, 0o755);
    const badFolderCli = buildCli({
      configFolder: { ok: true, value: badFolderModeDir },
      stateFolder: { ok: true, value: join(root, "state-2") },
      sessionAdapter,
      probeSession,
      readStdin: () => Promise.resolve(""),
    });
    expect(
      await runEnvelope(badFolderCli, ["session", "status"]),
    ).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
    });

    const httpOriginDir = writeSecureConfig(join(root, "http-origin"), {
      kind: "browser-cookie-only",
      portalOrigin: "http://example-vic.compass.education",
    });
    const httpCli = buildCli({
      configFolder: { ok: true, value: httpOriginDir },
      stateFolder: { ok: true, value: join(root, "state-3") },
      sessionAdapter,
      probeSession,
      readStdin: () => Promise.resolve(""),
    });
    expect(await runEnvelope(httpCli, ["session", "status"])).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
    });

    const relativeCli = buildCli({
      configFolder: configFolderPath({
        COMPASS_CONFIG_DIR: "relative/config/path",
      }),
      stateFolder: { ok: true, value: join(root, "state-4") },
      sessionAdapter,
      probeSession,
      readStdin: () => Promise.resolve(""),
    });
    expect(await runEnvelope(relativeCli, ["session", "status"])).toMatchObject(
      {
        exitCode: 3,
        causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
      },
    );
  });

  test("distinguishes CONFIG_MISSING, SESSION_MISSING, SESSION_EXPIRED, and PORTAL_UNAVAILABLE repairs", async () => {
    const root = createTempFolder("compass-repairs-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const sessionAdapter = createMemorySessionAdapter();
    let statusCode = 200;
    const loopbackFetch = startLoopbackPortal((request) => {
      const cookie = request.headers.get("cookie") ?? "";
      if (statusCode === 401) {
        return new Response(`Rejected hostile echo: ${cookie}`, {
          status: 401,
          headers: { "x-echo-cookie": cookie },
        });
      }
      return new Response("Unavailable", { status: statusCode });
    });

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      sessionAdapter,
      probeSession: portalSessionProbe(loopbackFetch),
      readStdin: () => Promise.resolve(syntheticCookie),
    });

    const missingSession = await runEnvelope(cli, ["session", "status"]);
    expect(missingSession).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
      next: { kind: "command", command: "compass.session.import", args: [] },
    });

    await runEnvelope(cli, ["session", "import"]);

    statusCode = 401;
    const expired = await runEnvelope(cli, ["session", "status", "--json"]);
    expect(expired).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
      next: { kind: "command", command: "compass.session.refresh", args: [] },
    });
    expect(JSON.stringify(expired)).not.toContain(syntheticCookie);

    statusCode = 503;
    const unavailable = await runEnvelope(cli, ["session", "status", "--json"]);
    expect(unavailable).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      next: { kind: "retry" },
    });
    expect(JSON.stringify(unavailable)).not.toContain(syntheticCookie);
  });
});

describe("session refresh and pending", () => {
  test("session refresh works in Touch ID and No-touch seams and pending reports clean", async () => {
    for (const refreshMode of ["touch-id", "no-touch"] as const) {
      const root = createTempFolder(`compass-refresh-${refreshMode}-`);
      const stateDir = join(root, "state");
      const configDir = writeSecureConfig(
        root,
        {
          kind: "one-password",
          portalOrigin: exampleOrigin,
          credentialLabel: "parent-portal",
          refreshMode,
        },
        {
          "parent-portal": "op://fixture-vault/fixture-item/cookie",
        },
      );
      const sessionAdapter = createMemorySessionAdapter();
      const loopbackFetch = startLoopbackPortal(() =>
        Response.json({ ok: true }, { status: 200 }),
      );
      const seenModes: string[] = [];
      const fakeOnePassword: CredentialRefreshAdapter = (request) => {
        seenModes.push(request.refreshMode);
        const parsed = RedactedSession.parse(refreshedCookie);
        return Promise.resolve(
          parsed.ok
            ? { ok: true, session: parsed.value }
            : { ok: false, reason: parsed.reason },
        );
      };

      const cli = buildCli({
        configFolder: { ok: true, value: configDir },
        stateFolder: { ok: true, value: stateDir },
        sessionAdapter,
        refreshAdapter: fakeOnePassword,
        probeSession: portalSessionProbe(loopbackFetch),
        readStdin: () => Promise.resolve(""),
      });

      expect(await runEnvelope(cli, ["pending"])).toMatchObject({
        exitCode: 0,
        causeCode: "SUCCESS_UNCHANGED",
        data: { unfinished: [] },
      });
      expect(existsSync(stateDir)).toBe(false);

      const refreshed = await runEnvelope(cli, [
        "session",
        "refresh",
        "--json",
      ]);
      expect(refreshed).toMatchObject({
        exitCode: 0,
        outcome: "success",
        causeCode: "SUCCESS_COMPLETED",
        data: {
          portalOrigin: exampleOrigin,
          refreshMode,
          stored: true,
        },
      });
      expect(seenModes).toEqual([refreshMode]);
      expect(JSON.stringify(refreshed)).not.toContain(refreshedCookie);

      expect(await runEnvelope(cli, ["pending", "--json"])).toMatchObject({
        exitCode: 0,
        causeCode: "SUCCESS_UNCHANGED",
        data: { unfinished: [] },
      });
    }
  });

  test("session refresh refuses with DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE when CredentialLabel is missing or live No-touch lacks ProgramRequest.env", async () => {
    const root = createTempFolder("compass-cred-missing-");
    const configDir = writeSecureConfig(
      root,
      {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "missing-label",
        refreshMode: "no-touch",
      },
      {
        "other-label": "op://fixture-vault/fixture-item/cookie",
      },
    );
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );

    const missingLabelCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-1") },
      sessionAdapter: createMemorySessionAdapter(),
      probeSession: portalSessionProbe(loopbackFetch),
      readStdin: () => Promise.resolve(""),
    });
    expect(
      await runEnvelope(missingLabelCli, ["session", "refresh"]),
    ).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
    });

    const liveNoTouchDir = writeSecureConfig(
      join(root, "live-no-touch"),
      {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "parent-portal",
        refreshMode: "no-touch",
      },
      {
        "parent-portal": "op://fixture-vault/fixture-item/cookie",
      },
    );
    const liveNoTouchCli = buildCli({
      configFolder: { ok: true, value: liveNoTouchDir },
      stateFolder: { ok: true, value: join(root, "state-2") },
      sessionAdapter: createMemorySessionAdapter(),
      refreshAdapter: credentialRefreshAdapter(() => null),
      probeSession: portalSessionProbe(loopbackFetch),
      readStdin: () => Promise.resolve(""),
    });
    const liveNoTouchRan = await runInProcess(
      liveNoTouchCli.contract,
      liveNoTouchCli.setup,
    )(["session", "refresh"]);
    expect(liveNoTouchRan.kind).toBe("envelope");
    if (liveNoTouchRan.kind === "envelope") {
      expect(liveNoTouchRan.envelope.result).toMatchObject({
        exitCode: 3,
        causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
      });
      expect(JSON.stringify(liveNoTouchRan.envelope)).toContain(
        "ProgramRequest.env",
      );
    }
  });

  test("unconfirmed Keychain write is reported by pending and blocks next session import as unresolved", async () => {
    const root = createTempFolder("compass-pending-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const stateDir = join(root, "state");
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );

    const unconfirmedCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: createMemorySessionAdapter({ failReadBack: true }),
      probeSession: portalSessionProbe(loopbackFetch),
      readStdin: () => Promise.resolve(syntheticCookie),
    });
    expect(
      await runEnvelope(unconfirmedCli, ["session", "import"]),
    ).toMatchObject({
      exitCode: 3,
      outcome: "failed",
      causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
      transactionState: "unknown",
    });

    const pendingBefore = await runEnvelope(unconfirmedCli, ["pending"]);
    const expectedUnfinished = [
      {
        commandIdentity: "compass.session.import",
        portalOrigin: exampleOrigin,
      },
    ];
    expect(pendingBefore).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_UNCHANGED",
      data: { unfinished: expectedUnfinished },
    });

    const healthyCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: createMemorySessionAdapter(),
      probeSession: portalSessionProbe(loopbackFetch),
      readStdin: () => Promise.resolve(syntheticCookie),
    });
    expect(await runEnvelope(healthyCli, ["session", "import"])).toMatchObject({
      exitCode: 3,
      outcome: "refused",
      causeCode: "DOMAIN_COMPASS_UNRESOLVED",
    });
    expect(await runEnvelope(healthyCli, ["pending"])).toMatchObject({
      exitCode: 0,
      data: { unfinished: expectedUnfinished },
    });
  });
});
