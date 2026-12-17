import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { buildCli } from "../src/commands.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];

afterEach(() => {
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

function writeMailConfigOnly(root: string, mailJson: unknown): string {
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  const mailPath = join(configDir, "mail.json");
  writeFileSync(mailPath, JSON.stringify(mailJson, null, 2), { mode: 0o600 });
  chmodSync(mailPath, 0o600);
  chmodSync(configDir, 0o700);
  return configDir;
}

function writeFakeGogScript(root: string, body: string): string {
  const scriptPath = join(root, "fake-gog");
  writeFileSync(scriptPath, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

async function runEnvelope(
  cli: ReturnType<typeof buildCli>,
  argv: readonly string[],
) {
  const ran = await runInProcess(cli.contract, cli.setup)(argv);
  if (ran.kind !== "envelope")
    throw new Error(`Expected envelope result, got ${ran.kind}.`);
  return { exitCode: ran.exitCode, result: ran.envelope.result };
}

const unusedPortalProbe = () =>
  Promise.resolve({ kind: "unavailable", reason: "unused" } as const);

describe("compass mail status command", () => {
  test("succeeds read-only against gog provider with zero portal.json present", async () => {
    const root = createTempFolder("compass-30-cmd-gog-");
    const configDir = writeMailConfigOnly(root, {
      provider: {
        kind: "gog",
        account: "parent@example.com",
      },
      compassSchoolIds: ["school-001"],
    });
    const fakeGog = writeFakeGogScript(
      root,
      'printf \'{"status":"ok","checks":[{"name":"credentials","status":"ok"}]}\'',
    );

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedPortalProbe,
      gogExecutable: fakeGog,
      environment: {
        HOME: root,
        PATH: process.env.PATH,
        GOG_HOME: join(root, "gog-home"),
      },
      clock: () => 1_765_872_000_000,
    });

    const outcome = await runEnvelope(cli, ["mail", "status", "--json"]);
    expect(outcome.exitCode, JSON.stringify(outcome.result)).toBe(0);
    expect(outcome.result.causeCode).toBe("SUCCESS_UNCHANGED");
    expect(outcome.result.data).toMatchObject({
      ready: true,
      providerKind: "gog",
      schoolCount: 1,
    });
  });

  test("succeeds read-only against eml-folder provider with zero portal.json present", async () => {
    const root = createTempFolder("compass-30-cmd-eml-");
    const emlFolder = join(root, "eml-inbox");
    mkdirSync(emlFolder, { recursive: true });
    const configDir = writeMailConfigOnly(root, {
      provider: {
        kind: "eml-folder",
        folderPath: emlFolder,
      },
      compassSchoolIds: ["school-001", "school-002"],
    });

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedPortalProbe,
      gogExecutable: null,
      environment: { HOME: root, PATH: process.env.PATH },
      clock: () => 1_765_872_000_000,
    });

    const outcome = await runEnvelope(cli, ["mail", "status", "--json"]);
    expect(outcome.exitCode, JSON.stringify(outcome.result)).toBe(0);
    expect(outcome.result.causeCode).toBe("SUCCESS_UNCHANGED");
    expect(outcome.result.data).toMatchObject({
      ready: true,
      providerKind: "eml-folder",
      schoolCount: 2,
    });
  });

  test("refuses missing mail.json with DOMAIN_COMPASS_MAIL_CONFIG_MISSING", async () => {
    const root = createTempFolder("compass-30-cmd-missing-");
    const emptyConfigDir = join(root, "config");
    mkdirSync(emptyConfigDir, { recursive: true });
    chmodSync(emptyConfigDir, 0o700);

    const cli = buildCli({
      configFolder: { ok: true, value: emptyConfigDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedPortalProbe,
      gogExecutable: null,
      environment: { HOME: root, PATH: process.env.PATH },
      clock: () => 1_765_872_000_000,
    });

    const outcome = await runEnvelope(cli, ["mail", "status", "--json"]);
    expect(outcome.exitCode, JSON.stringify(outcome.result)).toBe(3);
    expect(outcome.result.causeCode).toBe("DOMAIN_COMPASS_MAIL_CONFIG_MISSING");
  });

  test("maps gog auth doctor status error on exit 0 to DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED", async () => {
    const root = createTempFolder("compass-30-cmd-doctor-err-");
    const configDir = writeMailConfigOnly(root, {
      provider: {
        kind: "gog",
        account: "parent@example.com",
      },
      compassSchoolIds: ["school-001"],
    });
    const fakeGog = writeFakeGogScript(
      root,
      'printf \'{"status":"error","checks":[{"name":"keyring.password","status":"error","message":"missing"}]}\'',
    );

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedPortalProbe,
      gogExecutable: fakeGog,
      environment: { HOME: root, PATH: process.env.PATH },
      clock: () => 1_765_872_000_000,
    });

    const outcome = await runEnvelope(cli, ["mail", "status", "--json"]);
    expect(outcome.exitCode, JSON.stringify(outcome.result)).toBe(3);
    expect(outcome.result.causeCode).toBe(
      "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
    );
  });

  test("maps missing gog executable to DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE and exit 7 to TRANSIENT_COMPASS_MAIL_UNAVAILABLE", async () => {
    const root = createTempFolder("compass-30-cmd-unavail-");
    const configDir = writeMailConfigOnly(root, {
      provider: {
        kind: "gog",
        account: "parent@example.com",
      },
      compassSchoolIds: ["school-001"],
    });

    const missingBin = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedPortalProbe,
      gogExecutable: null,
      environment: { HOME: root, PATH: process.env.PATH },
      clock: () => 1_765_872_000_000,
    });
    const missingOutcome = await runEnvelope(missingBin, [
      "mail",
      "status",
      "--json",
    ]);
    expect(missingOutcome.exitCode, JSON.stringify(missingOutcome.result)).toBe(
      3,
    );
    expect(missingOutcome.result.causeCode).toBe(
      "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
    );

    const fakeRateLimitedGog = writeFakeGogScript(
      root,
      'printf \'{"error":{"class":"rate_limited","code":7,"message":"quota exceeded"}}\'; exit 7',
    );
    const rateLimited = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedPortalProbe,
      gogExecutable: fakeRateLimitedGog,
      environment: { HOME: root, PATH: process.env.PATH },
      clock: () => 1_765_872_000_000,
    });
    const transientOutcome = await runEnvelope(rateLimited, [
      "mail",
      "status",
      "--json",
    ]);
    expect(
      transientOutcome.exitCode,
      JSON.stringify(transientOutcome.result),
    ).toBe(75);
    expect(transientOutcome.result.causeCode).toBe(
      "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
    );
  });
});
