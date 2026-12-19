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
import { git } from "./support/git-fixture.ts";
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

const compassOriginPattern = /[a-z0-9-]+\.compass\.education/gi;
const onePasswordUriPattern = /\bop:\/\/[A-Za-z0-9_-]{2,}\/[A-Za-z0-9_-]{2,}/g;

function collectPrivacyViolations(relativePath: string): string[] {
  const fullPath = join(repoRoot, relativePath);
  const stat = lstatSync(fullPath, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) return [];
  const content = readFileSync(fullPath, "utf8");
  const originViolations = (content.match(compassOriginPattern) ?? [])
    .filter((match) => match.toLowerCase() !== "example-vic.compass.education")
    .map((match) => `${relativePath}: non-example origin ${match}`);
  const uriViolations = (content.match(onePasswordUriPattern) ?? [])
    .filter((uri) => uri !== "op://fixture-vault/fixture-item")
    .map((uri) => `${relativePath}: 1Password URI ${uri}`);
  return [...originViolations, ...uriViolations];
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
    const compassConfig = join(xdgConfig, "nathanvale.com", "compass");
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

    expect(
      child.exitCode,
      `${child.stderr.toString()}${child.stdout.toString()}`,
    ).toBe(3);
    expect(child.stderr.toString()).toBe("");
    const parsed: unknown = JSON.parse(child.stdout.toString());
    expect(parsed).toMatchObject({
      result: {
        commandIdentity: "compass.session.status",
        causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
      },
    });
  });

  test("subprocess session import refuses empty input file cleanly without leaking secrets", () => {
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
    const emptyCookiePath = join(workspace, "cookie.txt");
    writeFileSync(emptyCookiePath, "   \n", { mode: 0o600 });

    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "run",
        cliPath,
        "session",
        "import",
        "--file",
        emptyCookiePath,
      ],
      {
        cwd: workspace,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: workspace,
          COMPASS_CONFIG_DIR: compassConfig,
          COMPASS_STATE_DIR: join(workspace, "state"),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      },
    );

    expect(
      child.exitCode,
      `${child.stderr.toString()}${child.stdout.toString()}`,
    ).toBe(3);
    expect(child.stdout.toString()).toBe("");
    expect(child.stderr.toString()).toContain(
      "DOMAIN_COMPASS_SESSION_INPUT_EMPTY",
    );
    expect(child.stderr.toString()).toContain("Repair:");
  });

  test("tracked repository files contain zero real Compass school origins or 1Password vault/item URIs", () => {
    const trackedFiles = git(repoRoot, "ls-files", "-z")
      .split("\0")
      .filter((entry) => entry.length > 0);
    const violations = trackedFiles.flatMap(collectPrivacyViolations);
    expect(violations).toEqual([]);
  });
});
