import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { contractFor, runInProcess } from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import { stateAddon } from "agent-cli-kernel/addons/state";
import { buildCli } from "../src/commands.ts";
import {
  portalFolderPath,
  readCredentialMapLabel,
  readPortalConfigFolder,
} from "../src/commands/portal-config.ts";
import { portalRefusalMap } from "../src/portal/refusal/rules.ts";
import { PortalOrigin, RedactedSession } from "../src/portal/rules.ts";
import { portalSessionProbe } from "../src/portal/session-probe.ts";
import type { PortalRequest, SessionAdapter } from "../src/session/rules.ts";
import { credentialRefreshAdapter } from "../src/session/adapter.ts";
import { buildSessionCommands } from "../src/commands/session-commands.ts";
import { testFolder } from "./support/test-folder.ts";

const exampleOrigin = "https://example-vic.compass.education";
const syntheticCookie = "ASP.NET_SessionId=synthetic-guard-cookie-77123";
const fixtureCredentialEntry = "op://fixture-vault/fixture-item/cookie";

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

function writeExecutableScript(
  root: string,
  name: string,
  body: string,
): string {
  const scriptPath = join(root, name);
  writeFileSync(scriptPath, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

function createMemorySessionAdapter(): SessionAdapter {
  const stored = new Map<string, RedactedSession>();
  return {
    read(origin) {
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

describe("state folder, config bounds, and pending guards", () => {
  test("relative or blank COMPASS_STATE_DIR is rejected and refused in pending, session import, and session refresh", async () => {
    for (const invalidStateDir of ["relative/state", "", "   "]) {
      const checked = portalFolderPath({ COMPASS_STATE_DIR: invalidStateDir });
      expect(checked.ok).toBe(false);
    }

    const root = createTempFolder("compass-bad-state-");
    const configDir = writeSecureConfig(
      root,
      {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "parent-portal",
        refreshMode: "touch-id",
      },
      {
        "parent-portal": fixtureCredentialEntry,
      },
    );
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );
    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: portalFolderPath({ COMPASS_STATE_DIR: "relative/state" }),
      sessionAdapter: createMemorySessionAdapter(),
      probeSession: portalSessionProbe(loopbackFetch),
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });

    expect(await runEnvelope(cli, ["pending"])).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_PRECONDITION_UNMET",
    });
    expect(
      await runEnvelope(cli, [
        "session",
        "import",
        "--file",
        join(root, "cookie.txt"),
      ]),
    ).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    });
    expect(await runEnvelope(cli, ["session", "refresh"])).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    });
  });

  test("lstatSync filesystem errors map to failed RuleCheck instead of throwing", () => {
    const root = createTempFolder("compass-lstat-err-");
    const blockingEntry = join(root, "not-a-folder");
    writeFileSync(blockingEntry, "plain-text", { mode: 0o600 });
    const impossibleFolder = join(blockingEntry, "child");

    const portalResult = readPortalConfigFolder({
      ok: true,
      value: impossibleFolder,
    });
    expect(portalResult.ok).toBe(false);

    const credentialResult = readCredentialMapLabel(
      impossibleFolder,
      "parent-portal",
    );
    expect(credentialResult.ok).toBe(false);
  });

  test("local JSON files exceeding 10 MiB are refused before reading", async () => {
    const root = createTempFolder("compass-oversize-");
    const configDir = writeSecureConfig(
      root,
      {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "parent-portal",
        refreshMode: "touch-id",
      },
      {
        "parent-portal": fixtureCredentialEntry,
      },
    );
    const oversizeBytes = 10 * 1024 * 1024 + 1;
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );

    const mapPath = join(configDir, "1password.json");
    truncateSync(mapPath, oversizeBytes);
    chmodSync(mapPath, 0o600);
    const oversizeMapCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-1") },
      sessionAdapter: createMemorySessionAdapter(),
      probeSession: portalSessionProbe(loopbackFetch),
    });
    expect(
      await runEnvelope(oversizeMapCli, ["session", "refresh"]),
    ).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
    });

    const portalPath = join(configDir, "portal.json");
    truncateSync(portalPath, oversizeBytes);
    chmodSync(portalPath, 0o600);
    expect(
      await runEnvelope(oversizeMapCli, ["session", "status"]),
    ).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
    });
  });

  test("pending refuses when state.history fails for an unfinished operation", async () => {
    const root = createTempFolder("compass-history-fail-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const stateDir = join(root, "state");
    const realState = stateAddon({ root: stateDir, report: "compass.pending" });
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );
    const probeSession = portalSessionProbe(loopbackFetch);

    const unconfirmedCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: {
        read: () => Promise.resolve(null),
        write: () => Promise.resolve(true),
      },
      probeSession,
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });
    expect(
      await runEnvelope(unconfirmedCli, [
        "session",
        "import",
        "--file",
        join(root, "cookie.txt"),
      ]),
    ).toMatchObject({
      causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
    });

    const brokenHistoryState: ReturnType<typeof stateAddon> = {
      ...realState,
      history: () => Promise.resolve({ ok: false, reason: "corrupt" }),
    };
    const [, , pending] = buildSessionCommands({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: createMemorySessionAdapter(),
      probeSession,
      state: brokenHistoryState,
    });
    const contract = contractFor({
      cli: "compass",
      commands: [pending],
      causes: portalRefusalMap,
      state: brokenHistoryState.descriptor,
      installedAddons: ["state", "programs"],
    });
    const ran = await runInProcess(contract, {
      addons: { programs: programsAddon() },
      emergencyRecord: brokenHistoryState.emergencyRecord,
    })(["pending"]);
    expect(ran.kind).toBe("envelope");
    if (ran.kind === "envelope") {
      expect(ran.envelope.result).toMatchObject({
        exitCode: 3,
        causeCode: "DOMAIN_PRECONDITION_UNMET",
      });
    }
  });
});

describe("program truncation and strict base64 decoding", () => {
  test("Keychain read rejects truncated output and malformed or non-canonical b64 payloads", async () => {
    const root = createTempFolder("compass-kc-read-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );
    const probeSession = portalSessionProbe(loopbackFetch);

    const truncatedSecurity = writeExecutableScript(
      root,
      "security-truncated.sh",
      `dd if=/dev/zero bs=1024 count=70 2>/dev/null | tr '\\0' 'a'`,
    );
    const truncatedCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-1") },
      securityExecutable: truncatedSecurity,
      probeSession,
    });
    expect(
      await runEnvelope(truncatedCli, ["session", "status"]),
    ).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
    });

    for (const badPayload of [
      "b64:",
      "b64:not-valid!",
      "b64:abc",
      "b64:AAB=",
    ]) {
      const badScript = writeExecutableScript(
        root,
        `security-bad-${String(badPayload.length)}.sh`,
        `printf '%s\\n' '${badPayload}'`,
      );
      const badCli = buildCli({
        configFolder: { ok: true, value: configDir },
        stateFolder: { ok: true, value: join(root, "state-bad") },
        securityExecutable: badScript,
        probeSession,
      });
      expect(await runEnvelope(badCli, ["session", "status"])).toMatchObject({
        exitCode: 3,
        causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
      });
    }

    const encodedCookie = Buffer.from(syntheticCookie, "utf8").toString(
      "base64",
    );
    const validScript = writeExecutableScript(
      root,
      "security-valid.sh",
      `printf 'b64:%s\\n' '${encodedCookie}'`,
    );
    const validCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-valid") },
      securityExecutable: validScript,
      probeSession,
    });
    expect(await runEnvelope(validCli, ["session", "status"])).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_UNCHANGED",
    });
  });

  test("Keychain write rejects truncated output instead of treating it as stored", async () => {
    const root = createTempFolder("compass-kc-write-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );
    const truncatedWriteScript = writeExecutableScript(
      root,
      "security-write-truncated.sh",
      `cat >/dev/null; dd if=/dev/zero bs=1024 count=6 2>/dev/null | tr '\\0' 'w'`,
    );
    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      securityExecutable: truncatedWriteScript,
      probeSession: portalSessionProbe(loopbackFetch),
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });
    expect(
      await runEnvelope(cli, [
        "session",
        "import",
        "--file",
        join(root, "cookie.txt"),
      ]),
    ).toMatchObject({
      exitCode: 3,
      outcome: "failed",
      causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
    });
  });

  test("1Password read rejects truncated output and invalid credential entries", async () => {
    const root = createTempFolder("compass-op-read-");
    const configDir = writeSecureConfig(
      root,
      {
        kind: "one-password",
        portalOrigin: exampleOrigin,
        credentialLabel: "parent-portal",
        refreshMode: "touch-id",
      },
      {
        "parent-portal": fixtureCredentialEntry,
      },
    );
    const loopbackFetch = startLoopbackPortal(() =>
      Response.json({ ok: true }, { status: 200 }),
    );
    const truncatedOp = writeExecutableScript(
      root,
      "op-truncated.sh",
      `dd if=/dev/zero bs=1024 count=70 2>/dev/null | tr '\\0' 'x'`,
    );
    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      sessionAdapter: createMemorySessionAdapter(),
      onePasswordExecutable: truncatedOp,
      probeSession: portalSessionProbe(loopbackFetch),
    });
    expect(await runEnvelope(cli, ["session", "refresh"])).toMatchObject({
      exitCode: 3,
      causeCode: "DOMAIN_COMPASS_CREDENTIALS_UNAVAILABLE",
    });

    const parsedOrigin = PortalOrigin.parse(exampleOrigin);
    expect(parsedOrigin.ok).toBe(true);
    if (!parsedOrigin.ok) return;
    const directAdapter = credentialRefreshAdapter(() => null);
    const invalidEntryResult = await directAdapter({
      origin: parsedOrigin.value,
      credentialEntry: "plain-item-id-without-op-scheme",
      refreshMode: "touch-id",
      programs: {
        inspect: () => {
          throw new Error("should not run");
        },
        supplied: () => {
          throw new Error("should not run");
        },
        domain: () => {
          throw new Error("should not run");
        },
      },
    });
    expect(invalidEntryResult.ok).toBe(false);
  });
});
