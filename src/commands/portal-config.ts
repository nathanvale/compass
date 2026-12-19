import { lstatSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import { xdgBaseFolder } from "agent-cli-kernel/xdg-base";
import { portalRefusalRecord } from "../portal/refusal/rules.ts";
import type {
  PortalConfig,
  RedactedSession,
  RuleCheck,
} from "../portal/rules.ts";
import {
  readCauseCode,
  readCredentialMap,
  readPortalConfig,
} from "../portal/rules.ts";
import type { SessionAdapter } from "../session/rules.ts";

const configDirEnv = "COMPASS_CONFIG_DIR";
const stateDirEnv = "COMPASS_STATE_DIR";
const ownerFolder = "nathanvale.com";
const toolFolder = "compass";
const requiredFolderMode = 0o700;
const requiredEntryMode = 0o600;
const modeMask = 0o777;
const maxPrivateJsonBytes = 10 * 1024 * 1024;

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function readEnvironmentString(
  environment: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(environment, key)) return undefined;
  const value = new Map(Object.entries(environment)).get(key);
  return typeof value === "string" ? value : undefined;
}

export function configFolderPath(
  environment: Readonly<Record<string, string | undefined>>,
): RuleCheck<string> {
  const override = readEnvironmentString(environment, configDirEnv);
  if (override !== undefined) {
    if (override.trim().length === 0 || !isAbsolute(override))
      return fail("COMPASS_CONFIG_DIR must be an absolute path.");
    return { ok: true, value: normalize(override) };
  }
  const base = xdgBaseFolder(environment, "config");
  if (base === undefined)
    return fail(
      "Could not resolve config folder from COMPASS_CONFIG_DIR, XDG_CONFIG_HOME, or HOME.",
    );
  return { ok: true, value: join(base, ownerFolder, toolFolder) };
}

export function portalFolderPath(
  environment: Readonly<Record<string, string | undefined>>,
): RuleCheck<string> {
  const override = readEnvironmentString(environment, stateDirEnv);
  if (override !== undefined) {
    if (override.trim().length === 0 || !isAbsolute(override))
      return fail("COMPASS_STATE_DIR must be an absolute path.");
    return { ok: true, value: normalize(override) };
  }
  const base = xdgBaseFolder(environment, "state");
  return {
    ok: true,
    value:
      base === undefined
        ? join(tmpdir(), "compass-state")
        : join(base, ownerFolder, toolFolder),
  };
}

export function readConfigJson(
  configFolder: string,
  entryName: string,
): RuleCheck<unknown> {
  let folderStat: ReturnType<typeof lstatSync>;
  try {
    folderStat = lstatSync(configFolder, { throwIfNoEntry: false });
  } catch (error) {
    return fail(
      `Could not inspect config folder at ${configFolder} (${readCauseCode(error)}).`,
    );
  }
  if (folderStat === undefined || !folderStat.isDirectory())
    return fail(`Config folder does not exist at ${configFolder}.`);
  const folderMode = folderStat.mode & modeMask;
  if (folderMode !== requiredFolderMode)
    return fail(
      `Config folder must have mode 0700 (found 0${folderMode.toString(8)}).`,
    );
  const entryPath = join(configFolder, entryName);
  let entryStat: ReturnType<typeof lstatSync>;
  try {
    entryStat = lstatSync(entryPath, { throwIfNoEntry: false });
  } catch (error) {
    return fail(
      `Could not inspect ${entryName} in ${configFolder} (${readCauseCode(error)}).`,
    );
  }
  if (entryStat === undefined || !entryStat.isFile())
    return fail(`Missing ${entryName} in ${configFolder}.`);
  const entryMode = entryStat.mode & modeMask;
  if (entryMode !== requiredEntryMode)
    return fail(
      `${entryName} must have mode 0600 (found 0${entryMode.toString(8)}).`,
    );
  if (entryStat.size > maxPrivateJsonBytes)
    return fail(`${entryName} exceeds the 10 MiB local JSON size limit.`);
  try {
    const parsed: unknown = JSON.parse(readFileSync(entryPath, "utf8"));
    return { ok: true, value: parsed };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return fail(`${entryName} is not valid JSON.`);
    }
    return fail(
      `Could not read ${entryName} in ${configFolder} (${readCauseCode(error)}).`,
    );
  }
}

export function readPortalConfigFolder(
  configFolder: RuleCheck<string>,
): RuleCheck<PortalConfig> {
  if (!configFolder.ok) return configFolder;
  const raw = readConfigJson(configFolder.value, "portal.json");
  if (!raw.ok) return raw;
  return readPortalConfig(raw.value);
}

export function readCredentialMapLabel(
  configFolder: string,
  credentialLabel: string,
): RuleCheck<string> {
  const raw = readConfigJson(configFolder, "1password.json");
  if (!raw.ok) return raw;
  const parsed = readCredentialMap(raw.value);
  if (!parsed.ok) return parsed;
  const entry = parsed.value.get(credentialLabel);
  if (entry === undefined)
    return fail(
      `Credential label ${credentialLabel} is not present in 1password.json.`,
    );
  return { ok: true, value: entry };
}

type PortalSessionRead =
  | {
      readonly ok: true;
      readonly config: PortalConfig;
      readonly session: RedactedSession;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_CONFIG_MISSING"
        | "DOMAIN_COMPASS_SESSION_MISSING";
      readonly record: ReturnType<typeof portalRefusalRecord>;
    };

export async function readPortalSession(
  setup: {
    readonly configFolder: RuleCheck<string>;
    readonly sessionAdapter: SessionAdapter;
  },
  programs: ProgramsCapability,
): Promise<PortalSessionRead> {
  const loaded = readPortalConfigFolder(setup.configFolder);
  if (!loaded.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
      record: portalRefusalRecord(
        loaded.reason,
        "Create portal.json with mode 0600 inside a 0700 config folder using a valid HTTPS portalOrigin.",
      ),
    };
  }
  const session = await setup.sessionAdapter.read(
    loaded.value.portalOrigin,
    programs,
  );
  if (session === null) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
      record: portalRefusalRecord(
        `No Session is stored in Keychain for ${loaded.value.portalOrigin.value}.`,
        "Run compass session import --file <path> to store a Session cookie in Keychain.",
      ),
    };
  }
  return { ok: true, config: loaded.value, session };
}
