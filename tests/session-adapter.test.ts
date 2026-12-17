import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCli } from "../src/commands.ts";
import { configFolderPath } from "../src/commands/portal-config.ts";
import { portalSessionProbe } from "../src/portal/session-probe.ts";
import { platformSessionAdapter } from "../src/session/adapter.ts";
import { PortalOrigin, RedactedSession } from "../src/portal/rules.ts";
import {
  createMemorySessionAdapter,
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

describe("session import, status, and guards", () => {
  test("session import reads --file into Keychain and session status succeeds against loopback portal", async () => {
    const root = createTempFolder("compass-session-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const sessionAdapter = createMemorySessionAdapter();
    const seenCookies: string[] = [];
    const loopbackFetch = startLoopbackPortal(servers, (request) => {
      seenCookies.push(request.headers.get("cookie") ?? "");
      return Response.json({ ok: true }, { status: 200 });
    });

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      sessionAdapter,
      probeSession: portalSessionProbe(loopbackFetch),
      readSessionInput: () => Promise.resolve(`${syntheticCookie}\n`),
    });

    const imported = await runEnvelope(cli, [
      "session",
      "import",
      "--file",
      join(root, "cookie.txt"),
      "--json",
    ]);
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
    const loopbackFetch = startLoopbackPortal(servers, () =>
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
    const loopbackFetch = startLoopbackPortal(servers, (request) => {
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
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });

    const missingSession = await runFullEnvelope(cli, ["session", "status"]);
    expect(missingSession.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
      next: {
        kind: "instruction",
        text: "Run compass session import --file <path> to store a Session cookie in Keychain.",
      },
    });
    expect(missingSession.message).toContain("Repair:");

    await runEnvelope(cli, [
      "session",
      "import",
      "--file",
      join(root, "cookie.txt"),
    ]);

    statusCode = 401;
    const expiredBrowserOnly = await runFullEnvelope(cli, [
      "session",
      "status",
      "--json",
    ]);
    expect(expiredBrowserOnly.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT",
      next: {
        kind: "instruction",
        text: "Sign in to the Portal in a browser, save the active cookie to a local file, and run compass session import --file <path>.",
      },
    });
    expect(expiredBrowserOnly.message).toContain(
      "Repair: Sign in to the Portal in a browser, save the active cookie to a local file, and run compass session import --file <path>.",
    );
    expect(JSON.stringify(expiredBrowserOnly)).not.toContain(syntheticCookie);

    const onePasswordConfigDir = writeSecureConfig(
      join(root, "one-password"),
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
    const onePasswordCli = buildCli({
      configFolder: { ok: true, value: onePasswordConfigDir },
      stateFolder: { ok: true, value: join(root, "state-op") },
      sessionAdapter,
      probeSession: portalSessionProbe(loopbackFetch),
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });
    const expiredOnePassword = await runFullEnvelope(onePasswordCli, [
      "session",
      "status",
      "--json",
    ]);
    expect(expiredOnePassword.result).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
      next: { kind: "command", command: "compass.session.refresh", args: [] },
    });
    expect(expiredOnePassword.message).toContain(
      "Repair: Run compass session refresh to renew the expired Session.",
    );

    statusCode = 503;
    const unavailable = await runFullEnvelope(cli, [
      "session",
      "status",
      "--json",
    ]);
    expect(unavailable.result).toMatchObject({
      exitCode: 75,
      causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
      next: { kind: "retry" },
    });
    expect(unavailable.message).toContain("Repair:");
    expect(JSON.stringify(unavailable)).not.toContain(syntheticCookie);
  });

  test("platformSessionAdapter matches the shared normative compass.session Keychain golden vector", async () => {
    const root = createTempFolder("compass-keychain-golden-");
    const capturePath = join(root, "security-stdin.txt");
    const argsPath = join(root, "security-args.txt");
    const fakeSecurity = join(root, "fake-security.sh");

    const goldenOrigin = "https://example-vic.compass.education";
    const goldenCookie =
      "ASP.NET_SessionId=golden-vector-42; cpsid=abc+def/123==";
    const expectedService = "compass.session";
    const expectedAccount = "https://example-vic.compass.education";
    const expectedStoredValue =
      "b64:QVNQLk5FVF9TZXNzaW9uSWQ9Z29sZGVuLXZlY3Rvci00MjsgY3BzaWQ9YWJjK2RlZi8xMjM9PQ==";
    const expectedStdinLine = `add-generic-password -U -s "${expectedService}" -a "${expectedAccount}" -w "${expectedStoredValue}"\n`;

    writeFileSync(
      fakeSecurity,
      [
        "#!/bin/sh",
        `printf '%s\n' "$@" > "${argsPath}"`,
        'if [ "$1" = "-i" ]; then',
        `  cat > "${capturePath}"`,
        "  exit 0",
        "fi",
        'if [ "$1" = "find-generic-password" ]; then',
        `  printf '%s\n' '${expectedStoredValue}'`,
        "  exit 0",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );

    const originCheck = PortalOrigin.parse(goldenOrigin);
    const sessionCheck = RedactedSession.parse(goldenCookie);
    expect(originCheck.ok).toBe(true);
    expect(sessionCheck.ok).toBe(true);
    if (!originCheck.ok || !sessionCheck.ok) return;

    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: goldenOrigin,
    });
    const loopbackFetch = startLoopbackPortal(servers, () =>
      Response.json({ ok: true }, { status: 200 }),
    );
    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: portalSessionProbe(loopbackFetch),
      readSessionInput: () => Promise.resolve(goldenCookie),
      securityExecutable: fakeSecurity,
    });

    const imported = await runEnvelope(cli, [
      "session",
      "import",
      "--file",
      join(root, "cookie.txt"),
      "--json",
    ]);
    expect(imported).toMatchObject({
      exitCode: 0,
      outcome: "success",
      causeCode: "SUCCESS_COMPLETED",
    });
    expect(readFileSync(capturePath, "utf8")).toBe(expectedStdinLine);

    const readArgs = readFileSync(argsPath, "utf8").trim().split("\n");
    expect(readArgs).toEqual([
      "find-generic-password",
      "-s",
      expectedService,
      "-a",
      expectedAccount,
      "-w",
    ]);

    const adapter = platformSessionAdapter(() => null);
    expect(adapter.checkWriteReady?.().ok).toBe(false);
  });
});
