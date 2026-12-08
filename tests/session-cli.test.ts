import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const cliPath = join(repoRoot, "src/cli.ts");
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

describe("runtime hygiene and privacy", () => {
  test("planted cwd .env setting COMPASS_CONFIG_DIR is ignored by bun run src/cli.ts", () => {
    const workspace = createTempFolder("compass-dotenv-");
    copyFileSync(join(repoRoot, "bunfig.toml"), join(workspace, "bunfig.toml"));
    writeFileSync(
      join(workspace, ".env"),
      "COMPASS_CONFIG_DIR=relative-planted-from-dotenv\n",
      "utf8",
    );

    const xdgConfig = join(workspace, "xdg-config");
    const compassConfig = join(xdgConfig, "compass");
    mkdirSync(compassConfig, { recursive: true });
    chmodSync(compassConfig, 0o700);
    const portalPath = join(compassConfig, "portal.json");
    writeFileSync(
      portalPath,
      JSON.stringify({
        kind: "browser-cookie-only",
        portalOrigin: "https://example-vic.compass.education",
      }),
      { mode: 0o600 },
    );
    chmodSync(portalPath, 0o600);

    const emptyBin = join(workspace, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });

    const child = Bun.spawnSync(
      [process.execPath, "run", cliPath, "session", "status", "--json"],
      {
        cwd: workspace,
        env: {
          PATH: emptyBin,
          HOME: workspace,
          XDG_CONFIG_HOME: xdgConfig,
          XDG_STATE_HOME: join(workspace, "xdg-state"),
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      },
    );

    expect(child.exitCode).toBe(3);
    expect(child.stderr.toString()).toBe("");
    const parsed: unknown = JSON.parse(child.stdout.toString());
    expect(parsed).toMatchObject({
      result: {
        commandIdentity: "compass.session.status",
        causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
      },
    });
  });

  test("subprocess session import refuses empty stdin cleanly without leaking secrets", () => {
    const workspace = createTempFolder("compass-subproc-");
    const compassConfig = join(workspace, "config");
    mkdirSync(compassConfig, { recursive: true });
    chmodSync(compassConfig, 0o700);
    const portalPath = join(compassConfig, "portal.json");
    writeFileSync(
      portalPath,
      JSON.stringify({
        kind: "browser-cookie-only",
        portalOrigin: "https://example-vic.compass.education",
      }),
      { mode: 0o600 },
    );
    chmodSync(portalPath, 0o600);

    const child = Bun.spawnSync(
      [process.execPath, "--no-env-file", "run", cliPath, "session", "import"],
      {
        cwd: workspace,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: workspace,
          COMPASS_CONFIG_DIR: compassConfig,
          COMPASS_STATE_DIR: join(workspace, "state"),
        },
        stdin: new TextEncoder().encode("   \n"),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      },
    );

    expect(child.exitCode).toBe(3);
    expect(child.stdout.toString()).toBe("");
    expect(child.stderr.toString()).toContain(
      "DOMAIN_COMPASS_SESSION_INPUT_EMPTY",
    );
  });

  test("tracked repository files contain zero real Compass school origins or 1Password vault/item URIs", () => {
    const listed = Bun.spawnSync(["git", "ls-files"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(listed.exitCode).toBe(0);
    const trackedFiles = listed.stdout
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const compassOriginPattern = /[a-z0-9-]+\.compass\.education/gi;
    const onePasswordUriPattern =
      /\bop:\/\/[A-Za-z0-9_-]{2,}\/[A-Za-z0-9_-]{2,}/g;
    const violations: string[] = [];

    for (const relativePath of trackedFiles) {
      const fullPath = join(repoRoot, relativePath);
      const stat = lstatSync(fullPath, { throwIfNoEntry: false });
      if (stat === undefined || !stat.isFile()) continue;
      const content = readFileSync(fullPath, "utf8");
      const origins = content.match(compassOriginPattern) ?? [];
      for (const match of origins) {
        if (match.toLowerCase() !== "example-vic.compass.education") {
          violations.push(`${relativePath}: non-example origin ${match}`);
        }
      }
      const opUris = content.match(onePasswordUriPattern) ?? [];
      for (const uri of opUris) {
        violations.push(`${relativePath}: 1Password URI ${uri}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
