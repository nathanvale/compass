import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  DiscoveredCommand,
  DiscoveredOption,
} from "./support/cli-probe.ts";
import { loadDiscoveredCommands } from "./support/cli-probe.ts";

type PathOptionManifestEntry =
  | {
      readonly kind: "json";
      readonly reason: string;
    }
  | {
      readonly kind: "non-json";
      readonly format: string;
      readonly reason: string;
    };

const readmeLocation = join(import.meta.dir, "../README.md");
const localInputOptionNamePattern =
  /(?:^--(?:file|batch|draft|erase)$|-file$)/i;
const localInputSummaryPattern = /\bpath\b.*\bfile\b|\bfile\b.*\bpath\b/i;
const jsonSummaryPattern = /\bjson\b/i;
const excludedOptionNames = new Set(["--out-dir", "--path"]);

const pathOptionManifest: Readonly<Record<string, PathOptionManifestEntry>> = {
  "session import :: --file": {
    kind: "non-json",
    format: "plain-text",
    reason: "Reads a raw Session cookie string from a local path.",
  },
};

function isLocalInputOption(option: DiscoveredOption): boolean {
  if (excludedOptionNames.has(option.name)) return false;
  return (
    localInputOptionNamePattern.test(option.name) ||
    localInputSummaryPattern.test(option.summary)
  );
}

function manifestKey(route: readonly string[], optionName: string): string {
  return `${route.join(" ")} :: ${optionName}`;
}

function collectMatchingOptions(
  commands: readonly DiscoveredCommand[],
): ReadonlyMap<string, DiscoveredOption> {
  const matched = new Map<string, DiscoveredOption>();
  for (const command of commands) {
    const firstSegment = command.route[0];
    if (firstSegment === undefined || firstSegment.startsWith("-")) continue;
    for (const option of command.options) {
      if (isLocalInputOption(option)) {
        matched.set(manifestKey(command.route, option.name), option);
      }
    }
  }
  return matched;
}

function checkPathOptionManifest(
  commands: readonly DiscoveredCommand[],
  manifest: Readonly<Record<string, PathOptionManifestEntry>>,
): readonly string[] {
  const matched = collectMatchingOptions(commands);
  const problems: string[] = [];
  for (const [key, option] of matched) {
    const entry = manifest[key];
    if (entry === undefined) {
      problems.push(`Unclassified input option: ${key}`);
      continue;
    }
    if (jsonSummaryPattern.test(option.summary) && entry.kind !== "json") {
      problems.push(
        `Option ${key} mentions JSON in its summary but is classified as ${entry.kind}.`,
      );
    }
  }
  for (const key of Object.keys(manifest)) {
    if (!matched.has(key)) {
      problems.push(`Stale manifest entry: ${key}`);
    }
  }
  return problems;
}

function checkReadmeRoutes(
  readmeText: string,
  routes: readonly (readonly string[])[],
): readonly string[] {
  const missing: string[] = [];
  for (const route of routes) {
    const joined = route.join(" ");
    const documented =
      readmeText.includes(`bun run start -- ${joined}`) ||
      readmeText.includes(`compass ${joined}`);
    if (!documented) {
      missing.push(`README.md does not document mounted route "${joined}".`);
    }
  }
  return missing;
}

describe("CLI docs and input-option manifest conformance", () => {
  test("every mounted route from --discover-all --json is documented in README.md", () => {
    const discovered = loadDiscoveredCommands();
    const mountedRoutes = discovered
      .map((command) => command.route)
      .filter(
        (route) => route.length > 0 && !(route[0]?.startsWith("-") ?? false),
      );
    const readmeText = readFileSync(readmeLocation, "utf8");
    expect(mountedRoutes.length).toBe(9);
    expect(checkReadmeRoutes(readmeText, mountedRoutes)).toEqual([]);
  });

  test("README.md route checker negative control catches an undocumented route", () => {
    const readmeText = readFileSync(readmeLocation, "utf8");
    const missing = checkReadmeRoutes(readmeText, [["phantom", "probe"]]);
    expect(missing).toEqual([
      'README.md does not document mounted route "phantom probe".',
    ]);
  });

  test("every local-input option in --discover-all --json is classified in the manifest with zero stale entries", () => {
    const discovered = loadDiscoveredCommands();
    expect(checkPathOptionManifest(discovered, pathOptionManifest)).toEqual([]);
  });

  test("manifest checker negative controls reject unclassified options, stale entries, and JSON summary mismatches", () => {
    const discovered = loadDiscoveredCommands();
    const unclassified = checkPathOptionManifest(discovered, {});
    const stale = checkPathOptionManifest(discovered, {
      ...pathOptionManifest,
      "alert list :: --draft": {
        kind: "json",
        reason: "Planted stale entry.",
      },
    });
    const jsonSummaryCommand: DiscoveredCommand = {
      commandIdentity: "compass.synthetic.import",
      route: ["synthetic", "import"],
      summary: "Synthetic command for negative control.",
      options: [
        {
          name: "--draft",
          aliases: [],
          summary: "Path to a JSON document to import.",
          required: true,
          repeatable: false,
          value: { kind: "string" },
        },
      ],
    };
    const jsonMismatch = checkPathOptionManifest([jsonSummaryCommand], {
      "synthetic import :: --draft": {
        kind: "non-json",
        format: "plain-text",
        reason: "Intentionally wrong classification.",
      },
    });
    expect(unclassified).toEqual([
      "Unclassified input option: session import :: --file",
    ]);
    expect(stale).toEqual(["Stale manifest entry: alert list :: --draft"]);
    expect(jsonMismatch).toEqual([
      "Option synthetic import :: --draft mentions JSON in its summary but is classified as non-json.",
    ]);
  });
});
