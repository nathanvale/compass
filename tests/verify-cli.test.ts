import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

const cliEntry = join(import.meta.dir, "../src/cli.ts");
const tempFolders: string[] = [];

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function spawnCli(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  cwd: string,
) {
  return Bun.spawnSync(
    [process.execPath, "--no-env-file", "run", cliEntry, ...argv],
    {
      cwd,
      env: { PATH: process.env.PATH ?? "", ...env },
      stdin: new Uint8Array(),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected JSON object from CLI output.");
  }
  return Object.fromEntries(Object.entries(parsed));
}

describe("verify-cli end-to-end smoke proof", () => {
  test("prints help, discovers all 9 routes, and executes every registered command cleanly", () => {
    const root = testFolder("compass-verify-cli-");
    tempFolders.push(root);
    const missingConfigDir = join(root, "missing-config");
    const stateDir = join(root, "state");
    const outDir = join(root, "out");
    const env = {
      COMPASS_CONFIG_DIR: missingConfigDir,
      COMPASS_STATE_DIR: stateDir,
    };

    const help = spawnCli(["--help"], env, root);
    expect(
      help.exitCode,
      `${help.stderr.toString()}${help.stdout.toString()}`,
    ).toBe(0);
    expect(help.stdout.toString()).toContain("compass");

    const discover = spawnCli(["--discover", "--json"], env, root);
    expect(
      discover.exitCode,
      `${discover.stderr.toString()}${discover.stdout.toString()}`,
    ).toBe(0);
    const discovered = parseJsonObject(discover.stdout.toString());
    const availablePaths = Array.isArray(discovered.availablePaths)
      ? discovered.availablePaths
      : [];
    const expectedCommands = [
      "compass.status",
      "compass.pending",
      "compass.session.status",
      "compass.session.import",
      "compass.session.refresh",
      "compass.feed.list",
      "compass.alert.list",
      "compass.attachment.download",
      "compass.feed.download",
    ];
    for (const commandIdentity of expectedCommands) {
      expect(availablePaths).toContain(commandIdentity);
    }

    const status = spawnCli(["status", "--json"], env, root);
    expect(
      status.exitCode,
      `${status.stderr.toString()}${status.stdout.toString()}`,
    ).toBe(0);
    expect(parseJsonObject(status.stdout.toString())).toMatchObject({
      result: {
        commandIdentity: "compass.status",
        causeCode: "SUCCESS_UNCHANGED",
        data: { ready: true },
      },
    });

    const pending = spawnCli(["pending", "--json"], env, root);
    expect(
      pending.exitCode,
      `${pending.stderr.toString()}${pending.stdout.toString()}`,
    ).toBe(0);
    expect(parseJsonObject(pending.stdout.toString())).toMatchObject({
      result: {
        commandIdentity: "compass.pending",
        causeCode: "SUCCESS_UNCHANGED",
      },
    });

    const configMissingInvocations: ReadonlyArray<{
      readonly argv: readonly string[];
      readonly identity: string;
    }> = [
      {
        argv: ["session", "status", "--json"],
        identity: "compass.session.status",
      },
      {
        argv: [
          "session",
          "import",
          "--file",
          join(root, "cookie.txt"),
          "--json",
        ],
        identity: "compass.session.import",
      },
      {
        argv: ["session", "refresh", "--json"],
        identity: "compass.session.refresh",
      },
      { argv: ["feed", "list", "--json"], identity: "compass.feed.list" },
      { argv: ["alert", "list", "--json"], identity: "compass.alert.list" },
      {
        argv: [
          "attachment",
          "download",
          "--attachment-id",
          "501",
          "--path",
          "/Services/FileDownload/FileRequestHandler?file=501",
          "--out-dir",
          outDir,
          "--json",
        ],
        identity: "compass.attachment.download",
      },
      {
        argv: ["feed", "download", "--out-dir", outDir, "--json"],
        identity: "compass.feed.download",
      },
    ];

    for (const invocation of configMissingInvocations) {
      const ran = spawnCli(invocation.argv, env, root);
      expect(
        ran.exitCode,
        `${ran.stderr.toString()}${ran.stdout.toString()}`,
      ).toBe(3);
      const envelope = parseJsonObject(ran.stdout.toString());
      expect(envelope).toMatchObject({
        result: {
          commandIdentity: invocation.identity,
          causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
        },
      });
      expect(String(envelope.message)).toContain("Repair:");
    }

    const badPath = spawnCli(
      [
        "attachment",
        "download",
        "--attachment-id",
        "501",
        "--path",
        "/Services/FileDownload/../secret.pdf",
        "--out-dir",
        outDir,
        "--json",
      ],
      env,
      root,
    );
    expect(
      badPath.exitCode,
      `${badPath.stderr.toString()}${badPath.stdout.toString()}`,
    ).toBe(3);
    expect(parseJsonObject(badPath.stdout.toString())).toMatchObject({
      result: {
        commandIdentity: "compass.attachment.download",
        causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      },
    });
  });
});
