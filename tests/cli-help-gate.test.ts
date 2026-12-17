import { describe, expect, test } from "bun:test";
import type { CliHelpGroup } from "../src/commands/cli-help.ts";
import { buildCliHelp } from "../src/commands/cli-help.ts";
import type {
  DiscoveredCommand,
  HelpAgentStartEntry,
} from "./support/cli-probe.ts";
import {
  loadDiscoveredCommands,
  loadHelpPayload,
  runCompassCli,
} from "./support/cli-probe.ts";

const validGroupNames: ReadonlySet<string> = new Set<CliHelpGroup>([
  "Session",
  "Mail",
  "Capture",
  "Feed",
  "Alerts",
  "Attachments",
  "State",
]);

const expectedCommandGroups: Readonly<Record<string, CliHelpGroup>> = {
  "compass.mail.status": "Mail",
  "compass.mail.export": "Mail",
  "compass.mail.dead-letter": "Mail",
  "compass.capture.stubs": "Capture",
  "compass.capture.add": "Capture",
  "compass.capture.export": "Capture",
  "compass.session.status": "Session",
  "compass.session.import": "Session",
  "compass.session.refresh": "Session",
  "compass.feed.list": "Feed",
  "compass.feed.download": "Feed",
  "compass.feed.export": "Feed",
  "compass.alert.list": "Alerts",
  "compass.attachment.download": "Attachments",
  "compass.pending": "State",
};

function isValidCliHelpGroup(value: unknown): boolean {
  return typeof value === "string" && validGroupNames.has(value);
}

function matchLongestDeclaredRoute(
  words: readonly string[],
  commands: readonly DiscoveredCommand[],
): DiscoveredCommand | undefined {
  let best: DiscoveredCommand | undefined = undefined;
  for (const command of commands) {
    if (
      command.route.length === 0 ||
      (command.route[0]?.startsWith("-") ?? false)
    ) {
      continue;
    }
    if (command.route.length > words.length) continue;
    const matches = command.route.every(
      (segment, index) => words[index] === segment,
    );
    if (
      matches &&
      (best === undefined || command.route.length > best.route.length)
    ) {
      best = command;
    }
  }
  return best;
}

type OptionLookupEntry = {
  readonly canonicalName: string;
  readonly takesValue: boolean;
};

function buildOptionLookup(
  command: DiscoveredCommand,
): ReadonlyMap<string, OptionLookupEntry> {
  const lookup = new Map<string, OptionLookupEntry>();
  for (const option of command.options) {
    const meta = {
      canonicalName: option.name,
      takesValue: option.value !== null,
    };
    lookup.set(option.name, meta);
    for (const alias of option.aliases) lookup.set(alias, meta);
  }
  return lookup;
}

function collectMissingRequired(
  commandText: string,
  matched: DiscoveredCommand,
  seenOptions: ReadonlySet<string>,
): readonly string[] {
  const missing: string[] = [];
  for (const option of matched.options) {
    if (option.required && !seenOptions.has(option.name)) {
      missing.push(
        `"${commandText}": missing required option "${option.name}" for ${matched.commandIdentity}.`,
      );
    }
  }
  return missing;
}

function verifyTailOptions(
  commandText: string,
  matched: DiscoveredCommand,
  tail: readonly string[],
): readonly string[] {
  const optionMap = buildOptionLookup(matched);
  const problems: string[] = [];
  const seenOptions = new Set<string>();
  let index = 0;
  while (index < tail.length) {
    const word = tail[index] ?? "";
    index += 1;
    if (!word.startsWith("-")) continue;
    const equalsAt = word.indexOf("=");
    const optionName = equalsAt >= 0 ? word.slice(0, equalsAt) : word;
    const declared = optionMap.get(optionName);
    if (declared === undefined) {
      problems.push(
        `"${commandText}": undeclared option "${optionName}" for ${matched.commandIdentity}.`,
      );
      continue;
    }
    seenOptions.add(declared.canonicalName);
    if (!declared.takesValue || equalsAt >= 0) continue;
    const nextWord = tail[index];
    if (nextWord === undefined || nextWord.startsWith("-")) {
      problems.push(
        `"${commandText}": option "${optionName}" requires a value placeholder.`,
      );
    } else {
      index += 1;
    }
  }
  return [
    ...problems,
    ...collectMissingRequired(commandText, matched, seenOptions),
  ];
}

function verifyOneAgentStartCommand(
  cli: string,
  entry: HelpAgentStartEntry,
  commands: readonly DiscoveredCommand[],
): readonly string[] {
  const words = entry.command.trim().split(/\s+/u).filter(Boolean);
  if (words.length < 2) {
    return [`"${entry.command}": expected CLI prefix and invocation words.`];
  }
  if (words[0] !== cli) {
    return [`"${entry.command}": expected CLI prefix "${cli}".`];
  }
  const rest = words.slice(1);
  if (rest[0] === "--discover-command") {
    return rest.length === 2 && (rest[1]?.length ?? 0) > 0
      ? []
      : [`"${entry.command}": --discover-command requires one identity slot.`];
  }
  const matched = matchLongestDeclaredRoute(rest, commands);
  if (matched === undefined) {
    return [
      `"${entry.command}": no mounted route matches "${rest.join(" ")}".`,
    ];
  }
  return verifyTailOptions(
    entry.command,
    matched,
    rest.slice(matched.route.length),
  );
}

function verifyAgentStartCommands(
  cli: string,
  entries: readonly HelpAgentStartEntry[],
  commands: readonly DiscoveredCommand[],
): readonly string[] {
  return entries.flatMap((entry) =>
    verifyOneAgentStartCommand(cli, entry, commands),
  );
}

describe("CLI help groups and agentStart conformance", () => {
  test("every domain command declares a valid CliHelpGroup and compass.status stays ungrouped", () => {
    const help = loadHelpPayload();
    const byIdentity = new Map(
      help.commands.map((entry) => [entry.commandIdentity, entry]),
    );
    expect(byIdentity.size).toBe(16);
    const statusEntry = byIdentity.get("compass.status");
    expect(statusEntry?.group).toBeUndefined();
    const mismatches: string[] = [];
    for (const [identity, expectedGroup] of Object.entries(
      expectedCommandGroups,
    )) {
      const actual = byIdentity.get(identity)?.group;
      if (!isValidCliHelpGroup(actual) || actual !== expectedGroup) {
        mismatches.push(
          `${identity}: expected ${expectedGroup}, got ${String(actual)}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  test("every agentStart command in --help --json resolves cleanly against --discover-all --json", () => {
    const help = loadHelpPayload();
    const discovered = loadDiscoveredCommands();
    expect(help.agentStart).toBeDefined();
    const entries = help.agentStart?.commands ?? [];
    expect(entries).toHaveLength(7);
    expect(verifyAgentStartCommands("compass", entries, discovered)).toEqual(
      [],
    );
  });

  test("agentStart verifier negative controls reject wrong CLI prefix, unmounted route, unknown option, and missing required option", () => {
    const discovered = loadDiscoveredCommands();
    const wrongPrefix = verifyAgentStartCommands(
      "compass",
      [{ command: "other session status", summary: "Wrong CLI name." }],
      discovered,
    );
    const unmountedRoute = verifyAgentStartCommands(
      "compass",
      [{ command: "compass ghost route", summary: "Unmounted route." }],
      discovered,
    );
    const unknownOption = verifyAgentStartCommands(
      "compass",
      [{ command: "compass feed list --bogus 1", summary: "Unknown option." }],
      discovered,
    );
    const missingRequired = verifyAgentStartCommands(
      "compass",
      [{ command: "compass session import", summary: "Missing --file." }],
      discovered,
    );
    expect(wrongPrefix.join("\n")).toContain('expected CLI prefix "compass"');
    expect(unmountedRoute.join("\n")).toContain("no mounted route matches");
    expect(unknownOption.join("\n")).toContain('undeclared option "--bogus"');
    expect(missingRequired.join("\n")).toContain(
      'missing required option "--file"',
    );
  });

  test("buildCliHelp refuses invalid inputs with a Repair line", () => {
    const validCommands = [{ route: ["session", "status"] }] as const;
    const invalidCases: readonly {
      readonly label: string;
      readonly run: () => unknown;
    }[] = [
      {
        label: "empty cli",
        run: () => buildCliHelp("", { commands: validCommands }),
      },
      {
        label: "untrimmed cli",
        run: () => buildCliHelp(" compass ", { commands: validCommands }),
      },
      {
        label: "whitespace inside cli",
        run: () => buildCliHelp("my compass", { commands: validCommands }),
      },
      {
        label: "control character in cli",
        run: () => buildCliHelp("compass\u0007", { commands: validCommands }),
      },
      {
        label: "format character in cli",
        run: () => buildCliHelp("compass\u200B", { commands: validCommands }),
      },
      {
        label: "empty commands",
        run: () => buildCliHelp("compass", { commands: [] }),
      },
      {
        label: "empty route in commands",
        run: () => buildCliHelp("compass", { commands: [{ route: [] }] }),
      },
      {
        label: "untrimmed summary",
        run: () =>
          buildCliHelp("compass", {
            commands: validCommands,
            summary: " padded ",
          }),
      },
      {
        label: "overlong summary",
        run: () =>
          buildCliHelp("compass", {
            commands: validCommands,
            summary: "s".repeat(241),
          }),
      },
      {
        label: "control character in note",
        run: () =>
          buildCliHelp("compass", {
            commands: validCommands,
            note: "line1\nline2",
          }),
      },
      {
        label: "overlong note",
        run: () =>
          buildCliHelp("compass", {
            commands: validCommands,
            note: "n".repeat(241),
          }),
      },
      {
        label: "unrecognized option key",
        run: () => {
          Reflect.apply(buildCliHelp, undefined, [
            "compass",
            { commands: validCommands, extraKey: true },
          ]);
        },
      },
      {
        label: "overlong cli pushing rendered command past 120 chars",
        run: () =>
          buildCliHelp("c".repeat(110), {
            commands: [{ route: ["session", "status"] }],
          }),
      },
    ];
    const missingRepair: string[] = [];
    for (const invalidCase of invalidCases) {
      let thrown: unknown = undefined;
      try {
        invalidCase.run();
      } catch (error) {
        thrown = error;
      }
      const message = thrown instanceof Error ? thrown.message : "";
      if (!message.includes("Repair:")) {
        missingRepair.push(
          `${invalidCase.label}: ${message || "did not throw"}`,
        );
      }
    }
    expect(missingRepair).toEqual([]);
  });

  test("buildCliHelp falls back to --discover-command when only status is mounted", () => {
    const discovered = loadDiscoveredCommands();
    const fallback = buildCliHelp("compass", {
      commands: [{ route: ["status"] }],
    });
    const fallbackCommands = fallback.agentStart?.commands ?? [];
    expect(fallbackCommands).toHaveLength(1);
    expect(fallbackCommands[0]?.command).toBe(
      "compass --discover-command <identity>",
    );
    expect(
      verifyAgentStartCommands("compass", fallbackCommands, discovered),
    ).toEqual([]);
    const combinedProse = `${fallback.summary ?? ""} ${fallback.agentStart?.note ?? ""}`;
    expect(combinedProse).toContain("--json");
    expect(combinedProse).toContain("--help");
    expect(combinedProse).toContain("--discover-command <identity>");
  });

  test("empty invocation, root --help, and route-prefix scoped help render expected output", () => {
    const emptyRun = runCompassCli([]);
    expect(
      emptyRun.exitCode,
      `${emptyRun.stderr.toString()}${emptyRun.stdout.toString()}`,
    ).toBe(0);
    expect(emptyRun.stdout.toString()).toContain("Start here (for AI agents):");

    const rootHelp = runCompassCli(["--help"]);
    expect(
      rootHelp.exitCode,
      `${rootHelp.stderr.toString()}${rootHelp.stdout.toString()}`,
    ).toBe(0);
    const rootOut = rootHelp.stdout.toString();
    expect(rootOut).toContain("Start here (for AI agents):");
    for (const heading of [
      "Alerts:",
      "Attachments:",
      "Capture:",
      "Feed:",
      "Mail:",
      "Session:",
      "State:",
      "Commands:",
    ]) {
      expect(rootOut).toContain(heading);
    }

    const scopedChecks: readonly {
      readonly prefix: string;
      readonly expectedGroup: CliHelpGroup;
      readonly expectedRoute: string;
    }[] = [
      {
        prefix: "mail",
        expectedGroup: "Mail",
        expectedRoute: "mail status",
      },
      {
        prefix: "capture",
        expectedGroup: "Capture",
        expectedRoute: "capture stubs",
      },
      {
        prefix: "session",
        expectedGroup: "Session",
        expectedRoute: "session status",
      },
      { prefix: "feed", expectedGroup: "Feed", expectedRoute: "feed list" },
      { prefix: "alert", expectedGroup: "Alerts", expectedRoute: "alert list" },
      {
        prefix: "attachment",
        expectedGroup: "Attachments",
        expectedRoute: "attachment download",
      },
    ];
    const scopedFailures: string[] = [];
    for (const check of scopedChecks) {
      const scoped = runCompassCli([check.prefix, "--help"]);
      const stdout = scoped.stdout.toString();
      if (scoped.exitCode !== 0) {
        scopedFailures.push(`${check.prefix}: exit ${String(scoped.exitCode)}`);
      }
      if (stdout.includes("Start here (for AI agents):")) {
        scopedFailures.push(
          `${check.prefix}: unexpectedly included agentStart`,
        );
      }
      if (
        !stdout.includes(`${check.expectedGroup}:`) ||
        !stdout.includes(check.expectedRoute)
      ) {
        scopedFailures.push(`${check.prefix}: missing expected group or route`);
      }
    }
    expect(scopedFailures).toEqual([]);
  });
});
