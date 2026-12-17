import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { buildCli } from "../src/commands.ts";
import { RedactedSession } from "../src/portal/rules.ts";
import { portalSessionProbe } from "../src/portal/session-probe.ts";
import type { CredentialRefreshAdapter } from "../src/session/adapter.ts";
import { credentialRefreshAdapter } from "../src/session/adapter.ts";
import {
  createMemorySessionAdapter,
  exampleOrigin,
  refreshedCookie,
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
      const loopbackFetch = startLoopbackPortal(servers, () =>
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
    const loopbackFetch = startLoopbackPortal(servers, () =>
      Response.json({ ok: true }, { status: 200 }),
    );

    const missingLabelCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-1") },
      sessionAdapter: createMemorySessionAdapter(),
      probeSession: portalSessionProbe(loopbackFetch),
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
    const loopbackFetch = startLoopbackPortal(servers, () =>
      Response.json({ ok: true }, { status: 200 }),
    );

    const unconfirmedCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      sessionAdapter: createMemorySessionAdapter({ failReadBack: true }),
      probeSession: portalSessionProbe(loopbackFetch),
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });
    const unconfirmedResult = await runFullEnvelope(unconfirmedCli, [
      "session",
      "import",
      "--file",
      join(root, "cookie.txt"),
    ]);
    expect(unconfirmedResult.result).toMatchObject({
      exitCode: 3,
      outcome: "failed",
      causeCode: "DOMAIN_COMPASS_SESSION_UNCONFIRMED",
      transactionState: "unknown",
    });
    expect(unconfirmedResult.message).toContain("Repair:");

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
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });
    expect(
      await runEnvelope(healthyCli, [
        "session",
        "import",
        "--file",
        join(root, "cookie.txt"),
      ]),
    ).toMatchObject({
      exitCode: 3,
      outcome: "refused",
      causeCode: "DOMAIN_COMPASS_UNRESOLVED",
    });
    expect(await runEnvelope(healthyCli, ["pending"])).toMatchObject({
      exitCode: 0,
      data: { unfinished: expectedUnfinished },
    });
  });

  test("missing security executable refuses session import before recording and leaves pending empty", async () => {
    const root = createTempFolder("compass-missing-security-");
    const configDir = writeSecureConfig(root, {
      kind: "browser-cookie-only",
      portalOrigin: exampleOrigin,
    });
    const stateDir = join(root, "state");
    const loopbackFetch = startLoopbackPortal(servers, () =>
      Response.json({ ok: true }, { status: 200 }),
    );

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: stateDir },
      securityExecutable: null,
      probeSession: portalSessionProbe(loopbackFetch),
      readSessionInput: () => Promise.resolve(syntheticCookie),
    });

    const refused = await runFullEnvelope(cli, [
      "session",
      "import",
      "--file",
      join(root, "cookie.txt"),
    ]);
    expect(refused.result).toMatchObject({
      exitCode: 3,
      outcome: "refused",
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      transactionState: "unchanged",
    });
    expect(refused.message).toContain("Repair:");

    expect(await runEnvelope(cli, ["pending"])).toMatchObject({
      exitCode: 0,
      causeCode: "SUCCESS_UNCHANGED",
      data: { unfinished: [] },
    });
  });
});
