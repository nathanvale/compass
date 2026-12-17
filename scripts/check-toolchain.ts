import { join } from "node:path";
import {
  compareVersions,
  createMiseAdapter,
  isMiseVersion,
  lockPlatformsWithUrl,
  type MiseAdapter,
  type MiseLockCheckResult,
  type MisePathResult,
  type MiseProbeOptions,
  type MiseVersion,
  type MiseVersionResult,
} from "./mise-adapter.ts";
import {
  type BunSupportFloor,
  type BunSupportRange,
  type BunVersion,
  isBunSupportFloor,
  isBunVersion,
  judgeBunSupportFloor,
  judgeLockEntries,
  parseBunSupportRange,
  type ReadBunSupportFloorResult,
  readBunSupportFloor,
  readPackageJsonSupportFloor,
  supportFloorVersion,
  TOOLCHAIN_DIAGNOSTICS,
  type ToolchainDiagnosticId,
  type ToolchainFinding,
  type ToolchainSeverity,
  toolchainFinding,
  unreadableFileFinding,
} from "./toolchain-diagnostics.ts";
import { readOptionalFile } from "./toolchain-files.ts";
import {
  type BunVersionDriftOptions,
  checkBunfigs,
  checkBunVersionDrift,
  checkWorkflowFiles,
  isRecord,
  judgeMiseVersion,
  loadWorkflowFiles,
  type WorkflowFile,
} from "./toolchain-workflows.ts";
import { runEntry } from "./refusal-entry.ts";

export {
  type BunSupportFloor,
  type BunSupportRange,
  type BunVersion,
  type BunVersionDriftOptions,
  checkWorkflowFiles,
  isBunSupportFloor,
  isBunVersion,
  judgeBunSupportFloor,
  parseBunSupportRange,
  type ReadBunSupportFloorResult,
  readBunSupportFloor,
  readPackageJsonSupportFloor,
  supportFloorVersion,
  TOOLCHAIN_DIAGNOSTICS,
  type ToolchainDiagnosticId,
  type ToolchainFinding,
  type ToolchainSeverity,
  type WorkflowFile,
};

export type ToolchainFiles = {
  readonly miseToml: string | null;
  readonly localMiseToml?: string | null | undefined;
};

export type ToolchainReadProblem = {
  readonly id: "D10" | "D21" | "D22" | "D23";
  readonly reason: "absent" | "malformed";
  readonly cause: string;
};

export type ReadToolchainResult =
  | {
      readonly ok: true;
      readonly pin: BunVersion;
      readonly minVersion: MiseVersion;
    }
  | { readonly ok: false; readonly problem: ToolchainReadProblem };

export type ToolchainInput = {
  readonly config: ReadToolchainResult;
  readonly lockfileExists: boolean;
  readonly lockfileContent?: string | null | undefined;
  readonly miseVersion: MiseVersionResult | null;
  readonly lockCheck: MiseLockCheckResult | null;
  readonly workflows: readonly WorkflowFile[];
  readonly supportFloor?: ReadBunSupportFloorResult | undefined;
  readonly activeBunVersion?: string | undefined;
  readonly activeBunPath?: string | undefined;
  readonly miseBunPath?: string | undefined;
  readonly miseBun?: MisePathResult | null | undefined;
  readonly untrustedSeverity?: ToolchainSeverity | undefined;
};

const TEMPLATE_PATTERN = /\{\{|\{%/;
const TRUST_KEYS = ["env", "settings"] as const;

function firstErrorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0]?.trim() ?? message;
}

function parseTomlFile(
  file: string,
  text: string,
):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly problem: ToolchainReadProblem } {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (error) {
    return {
      ok: false,
      problem: {
        id: "D23",
        reason: "malformed",
        cause: `${file} is not valid TOML (${firstErrorLine(error)}).`,
      },
    };
  }
  if (!isRecord(parsed))
    return {
      ok: false,
      problem: {
        id: "D23",
        reason: "malformed",
        cause: `${file} root value must be a TOML table.`,
      },
    };
  return { ok: true, data: parsed };
}

function findTrustProblem(
  file: string,
  raw: string,
  data: Record<string, unknown>,
): ToolchainReadProblem | undefined {
  for (const key of TRUST_KEYS)
    if (Object.hasOwn(data, key))
      return {
        id: "D10",
        reason: "malformed",
        cause: `${file} declares [${key}], which requires mise trust.`,
      };
  if (TEMPLATE_PATTERN.test(raw))
    return {
      id: "D10",
      reason: "malformed",
      cause: `${file} contains template syntax, which requires mise trust.`,
    };
  return undefined;
}

type ValidatedLayout =
  | {
      readonly ok: true;
      readonly minVersion: MiseVersion;
      readonly rawBun: unknown;
    }
  | { readonly ok: false; readonly problem: ToolchainReadProblem };

function d21Problem(cause: string): ValidatedLayout {
  return { ok: false, problem: { id: "D21", reason: "malformed", cause } };
}

function validateToolsTable(
  tools: unknown,
  localData: Record<string, unknown> | undefined,
): { readonly ok: true; readonly rawBun: unknown } | ValidatedLayout {
  if (!isRecord(tools))
    return d21Problem("mise.toml must declare [tools] with bun.");
  const unexpectedTool = Object.keys(tools).find((tool) => tool !== "bun");
  if (unexpectedTool !== undefined)
    return d21Problem(
      `mise.toml declares unexpected tool "${unexpectedTool}" under [tools].`,
    );
  if (!Object.hasOwn(tools, "bun"))
    return d21Problem("mise.toml is missing bun under [tools].");
  if (
    localData !== undefined &&
    isRecord(localData.tools) &&
    Object.hasOwn(localData.tools, "bun")
  )
    return d21Problem(
      ".config/mise.toml declares bun, which belongs only in mise.toml.",
    );
  return { ok: true, rawBun: tools.bun };
}

function validateMiseLayout(
  data: Record<string, unknown>,
  localData: Record<string, unknown> | undefined,
): ValidatedLayout {
  const unexpectedKey = Object.keys(data).find(
    (key) => key !== "min_version" && key !== "tools",
  );
  if (unexpectedKey !== undefined)
    return d21Problem(`mise.toml holds unexpected key "${unexpectedKey}".`);
  const minRaw = data.min_version;
  if (typeof minRaw !== "string" || !isMiseVersion(minRaw))
    return d21Problem(
      `mise.toml must set min_version to an exact mise version (got ${JSON.stringify(minRaw)}).`,
    );
  const tools = validateToolsTable(data.tools, localData);
  if (!tools.ok) return tools;
  return { ok: true, minVersion: minRaw, rawBun: tools.rawBun };
}

export function readToolchain(files: ToolchainFiles): ReadToolchainResult {
  if (files.miseToml === null)
    return {
      ok: false,
      problem: { id: "D21", reason: "absent", cause: "mise.toml is missing." },
    };
  const rootParsed = parseTomlFile("mise.toml", files.miseToml);
  if (!rootParsed.ok) return rootParsed;
  let localData: Record<string, unknown> | undefined;
  if (files.localMiseToml !== null && files.localMiseToml !== undefined) {
    const localParsed = parseTomlFile(".config/mise.toml", files.localMiseToml);
    if (!localParsed.ok) return localParsed;
    localData = localParsed.data;
  }
  const rootTrust = findTrustProblem(
    "mise.toml",
    files.miseToml,
    rootParsed.data,
  );
  if (rootTrust !== undefined) return { ok: false, problem: rootTrust };
  if (
    localData !== undefined &&
    files.localMiseToml !== undefined &&
    files.localMiseToml !== null
  ) {
    const localTrust = findTrustProblem(
      ".config/mise.toml",
      files.localMiseToml,
      localData,
    );
    if (localTrust !== undefined) return { ok: false, problem: localTrust };
  }
  const layout = validateMiseLayout(rootParsed.data, localData);
  if (!layout.ok) return layout;
  if (typeof layout.rawBun !== "string" || !isBunVersion(layout.rawBun))
    return {
      ok: false,
      problem: {
        id: "D22",
        reason: "malformed",
        cause: `mise.toml bun value ${JSON.stringify(layout.rawBun)} is not an exact x.y.z version.`,
      },
    };
  return { ok: true, pin: layout.rawBun, minVersion: layout.minVersion };
}

function judgeLockCheck(
  lockCheck: MiseLockCheckResult,
  pin: BunVersion,
  untrustedSeverity: ToolchainSeverity | undefined,
  lockfileContent: string | null | undefined,
): readonly ToolchainFinding[] {
  switch (lockCheck.kind) {
    case "missing":
      return [toolchainFinding("D1", "mise is not installed on PATH.")];
    case "timed-out":
      return [
        toolchainFinding(
          "D25",
          `${lockCheck.command} timed out after ${String(lockCheck.limitMilliseconds)} ms.`,
        ),
      ];
    case "untrusted":
      return [
        toolchainFinding(
          "D10",
          `mise reported an untrusted config (${lockCheck.stderrFirstLine}).`,
          untrustedSeverity,
        ),
      ];
    case "exited":
      return [
        toolchainFinding(
          "D9",
          `mise lock --check exited ${String(lockCheck.exitCode)} (${lockCheck.stderrFirstLine}).`,
        ),
      ];
    case "ok":
      return judgeLockEntries(
        lockCheck.entries,
        pin,
        lockPlatformsWithUrl(lockfileContent, pin),
      );
    default: {
      const unhandled: never = lockCheck;
      return unhandled;
    }
  }
}

function judgeMiseAndLock(
  facts: ToolchainInput,
  pin: BunVersion,
  minVersion: MiseVersion,
): readonly ToolchainFinding[] {
  if (facts.miseVersion === null) return [];
  const versionCheck = judgeMiseVersion(facts.miseVersion, minVersion);
  if (versionCheck !== "ready") return versionCheck;
  if (!facts.lockfileExists)
    return [toolchainFinding("D7", "mise.lock is missing.")];
  if (facts.lockCheck === null) return [];
  return judgeLockCheck(
    facts.lockCheck,
    pin,
    facts.untrustedSeverity,
    facts.lockfileContent,
  );
}

export function verifyToolchain(
  facts: ToolchainInput,
): readonly ToolchainFinding[] {
  if (!facts.config.ok)
    return [
      toolchainFinding(facts.config.problem.id, facts.config.problem.cause),
    ];
  const { pin, minVersion } = facts.config;
  const floorFindings =
    facts.supportFloor !== undefined && facts.activeBunVersion !== undefined
      ? judgeBunSupportFloor({
          floorResult: facts.supportFloor,
          pin,
          activeVersion: facts.activeBunVersion,
          activePath: facts.activeBunPath,
          miseBunPath: facts.miseBunPath,
          miseBun: facts.miseBun,
          untrustedSeverity: facts.untrustedSeverity,
        })
      : [];
  return [
    ...floorFindings,
    ...checkWorkflowFiles(facts.workflows, minVersion),
    ...judgeMiseAndLock(facts, pin, minVersion),
  ];
}

export type CheckToolchainOptions = {
  readonly root: string;
  readonly env?: MiseProbeOptions["env"] | undefined;
  readonly mise?: MiseAdapter | undefined;
  readonly includeWorkflows?: boolean | undefined;
  readonly includeSupportFloor?: boolean | undefined;
  readonly includeVersionDrift?: boolean | undefined;
  readonly allowedFixtures?: readonly string[] | undefined;
  readonly activeBunVersion?: string | undefined;
  readonly activeBunPath?: string | undefined;
  readonly untrustedSeverity?: ToolchainSeverity | undefined;
  readonly timeoutMilliseconds?: number | undefined;
};

export async function checkToolchain(
  options: CheckToolchainOptions,
): Promise<readonly ToolchainFinding[]> {
  const driftFindings =
    options.includeVersionDrift === false
      ? []
      : await checkBunVersionDrift({
          root: options.root,
          allowedFixtures: options.allowedFixtures,
        });
  return [
    ...(await checkMise(options)),
    ...(await checkBunfigs(options.root)),
    ...driftFindings,
  ];
}

function isToolchainFinding(
  value: ReadToolchainResult | ToolchainFinding,
): value is ToolchainFinding {
  return Object.hasOwn(value, "id");
}

function probeSupportFloor(
  options: CheckToolchainOptions,
  miseReady: boolean,
  mise: MiseAdapter,
  probeOptions: MiseProbeOptions,
) {
  if (options.includeSupportFloor === false) return {};
  const miseBun = miseReady ? mise.whichBun(probeOptions) : null;
  return {
    supportFloor: readPackageJsonSupportFloor(
      readOptionalFile(join(options.root, "package.json")),
    ),
    activeBunVersion: options.activeBunVersion ?? Bun.version,
    activeBunPath: options.activeBunPath ?? process.execPath,
    miseBun,
    miseBunPath: miseBun?.kind === "ok" ? miseBun.path : undefined,
  };
}

function readMiseConfigFromRoot(
  root: string,
): ReadToolchainResult | ToolchainFinding {
  const miseTomlRead = readOptionalFile(join(root, "mise.toml"));
  if (miseTomlRead.kind === "unreadable")
    return unreadableFileFinding("D23", "mise.toml", miseTomlRead.reason);
  const localRead = readOptionalFile(join(root, ".config/mise.toml"));
  if (localRead.kind === "unreadable")
    return unreadableFileFinding("D23", ".config/mise.toml", localRead.reason);
  return readToolchain({
    miseToml: miseTomlRead.kind === "ok" ? miseTomlRead.content : null,
    localMiseToml: localRead.kind === "ok" ? localRead.content : null,
  });
}

function isMiseReady(version: MiseVersionResult, minVersion: string): boolean {
  return (
    version.kind === "ok" && compareVersions(version.version, minVersion) >= 0
  );
}

function probeLockIfReady(
  hasLock: boolean,
  miseReady: boolean,
  mise: MiseAdapter,
  probeOptions: MiseProbeOptions,
): MiseLockCheckResult | null {
  return hasLock && miseReady ? mise.checkLock(probeOptions) : null;
}

async function checkMise(
  options: CheckToolchainOptions,
): Promise<readonly ToolchainFinding[]> {
  const config = readMiseConfigFromRoot(options.root);
  if (isToolchainFinding(config)) return [config];
  if (!config.ok)
    return verifyToolchain({
      config,
      lockfileExists: false,
      miseVersion: null,
      lockCheck: null,
      workflows: [],
      untrustedSeverity: options.untrustedSeverity,
    });
  const mise = options.mise ?? createMiseAdapter();
  const probeOptions = {
    cwd: options.root,
    env: options.env ?? process.env,
    timeoutMilliseconds: options.timeoutMilliseconds,
  };
  const miseVersion = mise.version(probeOptions);
  const miseReady = isMiseReady(miseVersion, config.minVersion);
  const lockRead = readOptionalFile(join(options.root, "mise.lock"));
  if (lockRead.kind === "unreadable")
    return [unreadableFileFinding("D7", "mise.lock", lockRead.reason)];
  const lockfileContent = lockRead.kind === "ok" ? lockRead.content : null;
  const hasLock = lockfileContent !== null;
  const workflows =
    options.includeWorkflows === false
      ? []
      : await loadWorkflowFiles(options.root);
  return verifyToolchain({
    config,
    lockfileExists: hasLock,
    lockfileContent,
    miseVersion,
    lockCheck: probeLockIfReady(hasLock, miseReady, mise, probeOptions),
    workflows,
    ...probeSupportFloor(options, miseReady, mise, probeOptions),
    untrustedSeverity: options.untrustedSeverity,
  });
}

async function main(root: string): Promise<number> {
  const findings = await checkToolchain({ root });
  for (const finding of findings) process.stderr.write(`${finding.detail}\n`);
  return findings.some((finding) => finding.severity === "FAIL") ? 1 : 0;
}

if (import.meta.main)
  await runEntry(
    {
      check: "check:toolchain",
      repair:
        "run mise install and then bun install from the repository root, then run bun run check:toolchain again.",
    },
    () => main(process.cwd()),
  );
