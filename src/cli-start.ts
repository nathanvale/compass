import type {
  AgentStartCommand,
  CommandDeclaration,
  ContractHelpInput,
} from "agent-cli-kernel";

export type CliCommandLabel =
  | "Session"
  | "Feed"
  | "Alerts"
  | "Attachments"
  | "State";

type CliStartOptions = {
  readonly commands: readonly Pick<CommandDeclaration, "route">[];
  readonly summary?: string;
  readonly note?: string;
};

type CuratedCommandSpec = {
  readonly route: readonly [string, ...string[]];
  readonly invocation: string;
  readonly summary: string;
};

const unsafeHelpCharacterPattern = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const whitespacePattern = /\s/u;
const maxHelpTextLength = 240;
const maxAgentStartCommandLength = 120;
const maxAgentStartSummaryLength = 160;
const maxAgentStartEntries = 8;
const allowedOptionKeys = new Set(["commands", "summary", "note"]);

const defaultSummary =
  "Read Compass Education Portal records through the local command contract.";
const defaultAgentStartNote =
  "Pass --json for machine envelopes, <route> --help for scoped help, and --discover-command <identity> for full input schemas and stations.";

const curatedCommandSpecs: readonly CuratedCommandSpec[] = [
  {
    route: ["session", "status"],
    invocation: "session status",
    summary: "Check local Portal config and Keychain Session validity.",
  },
  {
    route: ["session", "import"],
    invocation: "session import --file <path>",
    summary: "Store a Session cookie from a local path in Keychain.",
  },
  {
    route: ["session", "refresh"],
    invocation: "session refresh",
    summary: "Renew the Portal Session via 1Password and store in Keychain.",
  },
  {
    route: ["feed", "list"],
    invocation: "feed list",
    summary: "List recent Feed items from the configured Portal.",
  },
  {
    route: ["alert", "list"],
    invocation: "alert list",
    summary: "List active Alerts from the configured Portal.",
  },
  {
    route: ["feed", "download"],
    invocation: "feed download --out-dir <dir>",
    summary: "Download Attachments for matched Feed items into a directory.",
  },
  {
    route: ["attachment", "download"],
    invocation:
      "attachment download --attachment-id <id> --path <path> --out-dir <dir>",
    summary: "Download one Portal Attachment by ID and Download path.",
  },
  {
    route: ["pending"],
    invocation: "pending",
    summary: "Inspect unfinished changing operations in local state.",
  },
];

function isPlainObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwnProperty(source: object, key: string, label: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new Error(
      `${label}.${key} must be an own data property. Repair: pass a plain object with regular data properties to buildCliStart.`,
    );
  }
  return descriptor.value;
}

function validateCliName(cli: unknown): string {
  if (typeof cli !== "string") {
    throw new Error(
      "buildCliStart cli must be a string. Repair: pass a trimmed non-empty CLI name without whitespace or control characters.",
    );
  }
  if (cli.length === 0 || cli !== cli.trim()) {
    throw new Error(
      "buildCliStart cli must be trimmed and non-empty. Repair: pass a trimmed non-empty CLI name without whitespace or control characters.",
    );
  }
  if (whitespacePattern.test(cli)) {
    throw new Error(
      "buildCliStart cli cannot contain whitespace. Repair: pass a single CLI executable word without spaces.",
    );
  }
  if (unsafeHelpCharacterPattern.test(cli)) {
    throw new Error(
      "buildCliStart cli cannot contain control or format characters. Repair: remove control and format characters from the CLI name.",
    );
  }
  return cli;
}

function validateHelpText(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new Error(
      `${label} must be a string. Repair: pass a trimmed non-empty string of at most ${String(maxLength)} characters.`,
    );
  }
  if (value.length === 0 || value !== value.trim()) {
    throw new Error(
      `${label} must be trimmed and non-empty. Repair: trim leading and trailing whitespace and provide non-empty text.`,
    );
  }
  if (value.length > maxLength) {
    throw new Error(
      `${label} exceeds ${String(maxLength)} characters (${String(value.length)}). Repair: shorten ${label} to ${String(maxLength)} characters or fewer.`,
    );
  }
  if (unsafeHelpCharacterPattern.test(value)) {
    throw new Error(
      `${label} cannot contain control or format characters. Repair: remove control, line-separator, and format characters from ${label}.`,
    );
  }
  return value;
}

function validateRouteSegment(
  segment: unknown,
  commandIndex: number,
  segmentIndex: number,
): string {
  const label = `options.commands[${String(commandIndex)}].route[${String(segmentIndex)}]`;
  if (
    typeof segment !== "string" ||
    segment.length === 0 ||
    segment !== segment.trim()
  ) {
    throw new Error(
      `${label} must be a trimmed non-empty string. Repair: pass valid command declarations with non-empty route words.`,
    );
  }
  if (
    whitespacePattern.test(segment) ||
    unsafeHelpCharacterPattern.test(segment)
  ) {
    throw new Error(
      `${label} cannot contain whitespace or control characters. Repair: pass valid command declarations with plain route words.`,
    );
  }
  return segment;
}

function validateRoute(rawCommand: unknown, index: number): string {
  const label = `options.commands[${String(index)}]`;
  if (
    typeof rawCommand !== "object" ||
    rawCommand === null ||
    Array.isArray(rawCommand)
  ) {
    throw new Error(
      `${label} must be a command declaration object. Repair: pass mounted command declarations in options.commands.`,
    );
  }
  const route: unknown = Reflect.get(rawCommand, "route");
  if (!Array.isArray(route) || route.length === 0) {
    throw new Error(
      `${label}.route must be a non-empty array of route words. Repair: pass command declarations with non-empty route arrays.`,
    );
  }
  const words: string[] = [];
  for (let segmentIndex = 0; segmentIndex < route.length; segmentIndex += 1) {
    words.push(validateRouteSegment(route[segmentIndex], index, segmentIndex));
  }
  return words.join("\0");
}

function validateMountedRoutes(rawCommands: unknown): ReadonlySet<string> {
  if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
    throw new Error(
      "options.commands must be a non-empty array. Repair: pass all mounted command declarations in options.commands.",
    );
  }
  const routes = new Set<string>();
  for (let index = 0; index < rawCommands.length; index += 1) {
    routes.add(validateRoute(rawCommands[index], index));
  }
  return routes;
}

function validateOptions(rawOptions: unknown): {
  readonly mountedRoutes: ReadonlySet<string>;
  readonly summary: string;
  readonly note: string;
} {
  if (
    typeof rawOptions !== "object" ||
    rawOptions === null ||
    !isPlainObject(rawOptions)
  ) {
    throw new Error(
      "buildCliStart options must be a plain object. Repair: pass { commands, summary?, note? } to buildCliStart.",
    );
  }
  for (const key of Reflect.ownKeys(rawOptions)) {
    if (typeof key !== "string" || !allowedOptionKeys.has(key)) {
      throw new Error(
        `buildCliStart options has unrecognized key "${String(key)}". Repair: pass only commands, summary, and note in buildCliStart options.`,
      );
    }
  }
  const rawCommands = readOwnProperty(rawOptions, "commands", "options");
  const mountedRoutes = validateMountedRoutes(rawCommands);
  const rawSummary = Object.hasOwn(rawOptions, "summary")
    ? readOwnProperty(rawOptions, "summary", "options")
    : undefined;
  const rawNote = Object.hasOwn(rawOptions, "note")
    ? readOwnProperty(rawOptions, "note", "options")
    : undefined;
  const summary =
    rawSummary === undefined
      ? defaultSummary
      : validateHelpText(rawSummary, "options.summary", maxHelpTextLength);
  const note =
    rawNote === undefined
      ? defaultAgentStartNote
      : validateHelpText(rawNote, "options.note", maxHelpTextLength);
  return { mountedRoutes, summary, note };
}

function buildAgentStartEntry(
  commandText: string,
  summaryText: string,
  index: number,
): AgentStartCommand {
  const label = `help.agentStart.commands[${String(index)}]`;
  return {
    command: validateHelpText(
      commandText,
      `${label}.command`,
      maxAgentStartCommandLength,
    ),
    summary: validateHelpText(
      summaryText,
      `${label}.summary`,
      maxAgentStartSummaryLength,
    ),
  };
}

export function buildCliStart(
  cli: string,
  options: CliStartOptions,
): ContractHelpInput {
  const validCli = validateCliName(cli);
  const { mountedRoutes, summary, note } = validateOptions(options);
  const curated = curatedCommandSpecs
    .filter((spec) => mountedRoutes.has(spec.route.join("\0")))
    .slice(0, maxAgentStartEntries)
    .map((spec, index) =>
      buildAgentStartEntry(
        `${validCli} ${spec.invocation}`,
        spec.summary,
        index,
      ),
    );
  const entries =
    curated.length > 0
      ? curated
      : [
          buildAgentStartEntry(
            `${validCli} --discover-command <identity>`,
            "Inspect one declared command's input schema and stations.",
            0,
          ),
        ];
  const [first, ...rest] = entries;
  if (first === undefined) {
    throw new Error(
      "buildCliStart produced no agentStart commands. Repair: pass at least one mounted command declaration.",
    );
  }
  return {
    summary,
    agentStart: {
      note,
      commands: [first, ...rest],
    },
  };
}
