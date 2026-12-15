import { join } from "node:path";

export type DiscoveredOption = {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly required: boolean;
  readonly repeatable: boolean;
  readonly value: unknown;
};

export type DiscoveredCommand = {
  readonly commandIdentity: string;
  readonly route: readonly string[];
  readonly summary: string;
  readonly options: readonly DiscoveredOption[];
};

type HelpCommandEntry = {
  readonly commandIdentity: string;
  readonly route: readonly string[];
  readonly summary: string;
  readonly group: string | undefined;
};

export type HelpAgentStartEntry = {
  readonly command: string;
  readonly summary: string;
};

type HelpPayload = {
  readonly usage: string;
  readonly summary: string;
  readonly agentStart:
    | {
        readonly note: string | undefined;
        readonly commands: readonly HelpAgentStartEntry[];
      }
    | undefined;
  readonly commands: readonly HelpCommandEntry[];
};

const cliEntry = join(import.meta.dir, "../../src/cli.ts");
const repoRoot = join(import.meta.dir, "../..");

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return Object.fromEntries(Object.entries(value));
}

function readString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(`Expected string for ${label}.${key}.`);
  }
  return value;
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Expected optional string for ${label}.${key}.`);
  }
  return value;
}

function readStringArray(
  record: Record<string, unknown>,
  key: string,
  label: string,
): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new Error(`Expected string array for ${label}.${key}.`);
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`Expected string array for ${label}.${key}.`);
    }
    items.push(item);
  }
  return items;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
  label: string,
): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new Error(`Expected boolean for ${label}.${key}.`);
  }
  return value;
}

export function runCompassCli(argv: readonly string[]) {
  return Bun.spawnSync(
    [process.execPath, "--no-env-file", "run", cliEntry, ...argv],
    {
      cwd: repoRoot,
      env: { PATH: process.env.PATH ?? "" },
      stdin: new Uint8Array(),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

function parseEnvelopeData(rawStdout: string): Record<string, unknown> {
  const parsed = asRecord(JSON.parse(rawStdout));
  const result = parsed === undefined ? undefined : asRecord(parsed.result);
  const data = result === undefined ? undefined : asRecord(result.data);
  if (data === undefined) {
    throw new Error("Expected CLI envelope with result.data object.");
  }
  return data;
}

function parseOption(raw: unknown, label: string): DiscoveredOption {
  const optionRecord = asRecord(raw);
  if (optionRecord === undefined) {
    throw new Error(`Expected object for ${label}.`);
  }
  return {
    name: readString(optionRecord, "name", label),
    aliases: readStringArray(optionRecord, "aliases", label),
    summary: readString(optionRecord, "summary", label),
    required: readBoolean(optionRecord, "required", label),
    repeatable: readBoolean(optionRecord, "repeatable", label),
    value: optionRecord.value,
  };
}

function loadNavigationCommands(
  argv: readonly string[],
  label: string,
): {
  readonly data: Record<string, unknown>;
  readonly rawCommands: readonly unknown[];
} {
  const ran = runCompassCli(argv);
  if (ran.exitCode !== 0) {
    throw new Error(
      `${label} exited ${String(ran.exitCode)}: ${ran.stderr.toString()}`,
    );
  }
  const data = parseEnvelopeData(ran.stdout.toString());
  const rawCommands = data.commands;
  if (!Array.isArray(rawCommands)) {
    throw new Error(`Expected commands array in ${label}.`);
  }
  return { data, rawCommands };
}

export function loadDiscoveredCommands(): readonly DiscoveredCommand[] {
  const { rawCommands } = loadNavigationCommands(
    ["--discover-all", "--json"],
    "--discover-all --json",
  );
  return rawCommands.map((entry, index) => {
    const label = `discover.commands[${String(index)}]`;
    const entryRecord = asRecord(entry);
    const commandRecord =
      entryRecord === undefined ? undefined : asRecord(entryRecord.command);
    const inputRecord =
      entryRecord === undefined ? undefined : asRecord(entryRecord.input);
    if (commandRecord === undefined || inputRecord === undefined) {
      throw new Error(`Expected command and input objects in ${label}.`);
    }
    const rawOptions = inputRecord.options;
    if (!Array.isArray(rawOptions)) {
      throw new Error(`Expected options array in ${label}.input.`);
    }
    return {
      commandIdentity: readString(
        commandRecord,
        "commandIdentity",
        `${label}.command`,
      ),
      route: readStringArray(commandRecord, "route", `${label}.command`),
      summary: readString(commandRecord, "summary", `${label}.command`),
      options: rawOptions.map((option, optionIndex) =>
        parseOption(option, `${label}.input.options[${String(optionIndex)}]`),
      ),
    };
  });
}

export function loadHelpPayload(): HelpPayload {
  const { data, rawCommands } = loadNavigationCommands(
    ["--help", "--json"],
    "--help --json",
  );
  const commands: HelpCommandEntry[] = rawCommands.map((entry, index) => {
    const label = `help.commands[${String(index)}]`;
    const entryRecord = asRecord(entry);
    if (entryRecord === undefined) {
      throw new Error(`Expected object for ${label}.`);
    }
    return {
      commandIdentity: readString(entryRecord, "commandIdentity", label),
      route: readStringArray(entryRecord, "route", label),
      summary: readString(entryRecord, "summary", label),
      group: readOptionalString(entryRecord, "group", label),
    };
  });
  let agentStart: HelpPayload["agentStart"] = undefined;
  if (data.agentStart !== undefined) {
    const agentStartRecord = asRecord(data.agentStart);
    if (
      agentStartRecord === undefined ||
      !Array.isArray(agentStartRecord.commands)
    ) {
      throw new Error("Expected agentStart object with commands array.");
    }
    const startCommands = agentStartRecord.commands.map((entry, index) => {
      const label = `help.agentStart.commands[${String(index)}]`;
      const entryRecord = asRecord(entry);
      if (entryRecord === undefined) {
        throw new Error(`Expected object for ${label}.`);
      }
      return {
        command: readString(entryRecord, "command", label),
        summary: readString(entryRecord, "summary", label),
      };
    });
    agentStart = {
      note: readOptionalString(agentStartRecord, "note", "help.agentStart"),
      commands: startCommands,
    };
  }
  return {
    usage: readString(data, "usage", "help"),
    summary: readString(data, "summary", "help"),
    agentStart,
    commands,
  };
}
