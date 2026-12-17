import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkedLockPlatforms,
  compareVersions,
  type LockCheckEntry,
  type MisePathResult,
} from "./mise-adapter.ts";
import {
  TOOLCHAIN_DIAGNOSTICS,
  type ToolchainDiagnosticId,
  type ToolchainSeverity,
} from "./toolchain-catalog.ts";
import {
  type OptionalFileRead,
  unreadableFileRepair,
} from "./toolchain-files.ts";

export {
  TOOLCHAIN_DIAGNOSTICS,
  type ToolchainDiagnosticId,
  type ToolchainSeverity,
};

export type ToolchainFinding = {
  readonly id: ToolchainDiagnosticId;
  readonly severity: ToolchainSeverity;
  readonly check: string;
  readonly detail: string;
};

export const EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export type BunVersion = string & { readonly __brand: "BunVersion" };
export type BunSupportFloor = string & { readonly __brand: "BunSupportFloor" };

export type BunSupportRange = {
  readonly minVersion: BunVersion;
  readonly upperMajor?: number | undefined;
};

const FLOOR_PREFIX = ">=";
const UPPER_MAJOR_BOUND = /^ <([1-9]\d*)\.0\.0$/;

function versionMajor(version: BunVersion): number {
  return Number(version.slice(0, version.indexOf(".")));
}

export function isAboveRangeMajor(
  version: BunVersion,
  range: BunSupportRange,
): boolean {
  return (
    range.upperMajor !== undefined && versionMajor(version) >= range.upperMajor
  );
}

export function parseBunSupportRange(
  value: string,
): BunSupportRange | undefined {
  if (!value.startsWith(FLOOR_PREFIX)) return undefined;
  const rest = value.slice(FLOOR_PREFIX.length);
  const space = rest.indexOf(" ");
  const minPart = space < 0 ? rest : rest.slice(0, space);
  if (!isBunVersion(minPart)) return undefined;
  const withoutBuild = /^[^+]+/.exec(minPart)?.[0] ?? minPart;
  if (!isBunVersion(withoutBuild)) return undefined;
  if (space < 0) return { minVersion: withoutBuild };
  const bound = UPPER_MAJOR_BOUND.exec(rest.slice(space));
  if (bound === null) return undefined;
  const minMajor = versionMajor(withoutBuild);
  const upperMajor = Number(bound[1]);
  if (!Number.isSafeInteger(minMajor) || upperMajor !== minMajor + 1)
    return undefined;
  return { minVersion: withoutBuild, upperMajor };
}

export function isBunVersion(value: string): value is BunVersion {
  return EXACT_VERSION.test(value);
}

export function isBunSupportFloor(value: string): value is BunSupportFloor {
  return parseBunSupportRange(value) !== undefined;
}

export function supportFloorVersion(
  supportFloor: BunSupportFloor | BunSupportRange,
): BunVersion {
  if (typeof supportFloor !== "string") return supportFloor.minVersion;
  const parsed = parseBunSupportRange(supportFloor);
  if (parsed === undefined)
    throw new Error(`Invalid BunSupportFloor: ${supportFloor}`);
  return parsed.minVersion;
}

export function toolchainFinding(
  id: ToolchainDiagnosticId,
  cause: string,
  severityOverride?: ToolchainSeverity,
): ToolchainFinding {
  const spec = TOOLCHAIN_DIAGNOSTICS[id];
  return {
    id,
    severity: severityOverride ?? spec.severity,
    check: spec.check,
    detail: `${id}: ${cause} Repair: ${spec.repair}`,
  };
}

function canonicalBinaryPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function outOfRangeFinding(
  relation: string,
  activeVersion: string,
  supportFloor: BunSupportFloor,
  pin: BunVersion | undefined,
  minBun: BunVersion,
): ToolchainFinding {
  const target = pin ?? minBun;
  const pinnedNote = pin !== undefined ? `, pinned ${pin}` : "";
  return {
    id: "D4",
    severity: "FAIL",
    check: "bun",
    detail: `D4: found Bun ${activeVersion}, ${relation} ${supportFloor}${pinnedNote}. Repair: run mise install --locked. Then run each command as mise exec bun@${target} -- <command>. If mise reports bun@${target} missing, run mise install --locked first. In a hosted check, pin bun = "${target}" in mise.toml so mise install --locked installs it.`,
  };
}

function miseWhichWarning(detail: string): ToolchainFinding {
  return {
    id: "D3",
    severity: "WARN",
    check: "bun",
    detail: `D3: ${detail} Repair: run mise install --locked, then confirm mise which bun prints the Bun binary path.`,
  };
}

function judgeMisePathResult(
  miseBun: MisePathResult,
  activePath: string | undefined,
  untrustedSeverity: ToolchainSeverity | undefined,
): readonly ToolchainFinding[] {
  if (miseBun.kind === "ok")
    return compareBinaryPaths(activePath, miseBun.path);
  if (miseBun.kind === "missing")
    return [toolchainFinding("D1", "mise is not installed on PATH.")];
  if (miseBun.kind === "timed-out")
    return [
      toolchainFinding(
        "D25",
        `${miseBun.command} timed out after ${String(miseBun.limitMilliseconds)} ms.`,
      ),
    ];
  if (miseBun.kind === "untrusted")
    return [
      toolchainFinding(
        "D10",
        `mise reported an untrusted config (${miseBun.stderrFirstLine}).`,
        untrustedSeverity,
      ),
    ];
  if (miseBun.kind === "empty-output")
    return [
      miseWhichWarning(
        `${miseBun.command} exited 0 without printing a Bun path.`,
      ),
    ];
  const suffix =
    miseBun.stderrFirstLine !== "" ? ` (${miseBun.stderrFirstLine})` : "";
  return [
    miseWhichWarning(
      `mise which bun exited ${String(miseBun.exitCode)}${suffix}.`,
    ),
  ];
}

function judgeMiseBunPath(
  miseBun: MisePathResult | null | undefined,
  miseBunPath: string | undefined,
  activePath: string | undefined,
  untrustedSeverity: ToolchainSeverity | undefined,
): readonly ToolchainFinding[] {
  return miseBun !== undefined && miseBun !== null
    ? judgeMisePathResult(miseBun, activePath, untrustedSeverity)
    : compareBinaryPaths(activePath, miseBunPath);
}

function compareBinaryPaths(
  activePath: string | undefined,
  miseBunPath: string | undefined,
): readonly ToolchainFinding[] {
  if (
    activePath !== undefined &&
    activePath !== "" &&
    miseBunPath !== undefined &&
    miseBunPath !== "" &&
    canonicalBinaryPath(activePath) !== canonicalBinaryPath(miseBunPath)
  )
    return [
      toolchainFinding(
        "D3",
        `active Bun at ${activePath} is outside mise (${miseBunPath}).`,
      ),
    ];
  return [];
}

export type BunFloorJudgeInput = {
  readonly floorResult: ReadBunSupportFloorResult;
  readonly pin: BunVersion | undefined;
  readonly activeVersion: string;
  readonly activePath?: string | undefined;
  readonly miseBunPath?: string | undefined;
  readonly miseBun?: MisePathResult | null | undefined;
  readonly untrustedSeverity?: ToolchainSeverity | undefined;
};

export function judgeBunSupportFloor(
  input: BunFloorJudgeInput,
): readonly ToolchainFinding[] {
  const {
    floorResult,
    pin,
    activeVersion,
    activePath,
    miseBunPath,
    miseBun,
    untrustedSeverity,
  } = input;
  if (!floorResult.ok)
    return [
      floorResult.repair !== undefined
        ? {
            id: "D6",
            severity: "FAIL",
            check: "bun",
            detail: `D6: ${floorResult.detail} Repair: ${floorResult.repair}`,
          }
        : toolchainFinding("D6", floorResult.detail),
    ];
  if (pin !== undefined && compareVersions(floorResult.minBun, pin) > 0)
    return [
      toolchainFinding(
        "D6",
        `package.json devEngines.packageManager.version (${floorResult.supportFloor}) is above the mise.toml bun pin (${pin}).`,
      ),
    ];
  if (pin !== undefined && isAboveRangeMajor(pin, floorResult.range))
    return [
      toolchainFinding(
        "D6",
        `mise.toml bun pin (${pin}) is outside Support floor ${floorResult.supportFloor} (at or above major ${String(floorResult.range.upperMajor)}).`,
      ),
    ];
  if (
    !isBunVersion(activeVersion) ||
    compareVersions(activeVersion, floorResult.minBun) < 0
  )
    return [
      outOfRangeFinding(
        "below Support floor",
        activeVersion,
        floorResult.supportFloor,
        pin,
        floorResult.minBun,
      ),
    ];
  if (isAboveRangeMajor(activeVersion, floorResult.range))
    return [
      outOfRangeFinding(
        `above upper bound of Support floor`,
        activeVersion,
        floorResult.supportFloor,
        pin,
        floorResult.minBun,
      ),
    ];

  const findings: ToolchainFinding[] = [];
  if (pin !== undefined) {
    const order = compareVersions(activeVersion, pin);
    if (order > 0)
      findings.push(
        toolchainFinding(
          "D5",
          `found Bun ${activeVersion}, above pinned Bun ${pin} (Support floor ${floorResult.supportFloor}).`,
        ),
      );
    else if (order < 0)
      findings.push(
        toolchainFinding(
          "D5",
          `found Bun ${activeVersion}, below pinned Bun ${pin} but within Support floor ${floorResult.supportFloor}.`,
        ),
      );
  }
  findings.push(
    ...judgeMiseBunPath(miseBun, miseBunPath, activePath, untrustedSeverity),
  );
  return findings;
}

const BUN_LOCKED_URL_QUIRK =
  /^No lockfile URL found for bun@[^ ]+ on platform [^ ]+ \(--locked mode\)$/;

function judgeLockRow(
  platform: string,
  entry: LockCheckEntry | undefined,
  pin: BunVersion,
  hasPlatformUrl: boolean,
): readonly ToolchainFinding[] {
  const missing = `mise.lock is missing platform ${platform} for bun@${pin}.`;
  if (entry === undefined) return [toolchainFinding("D9", missing)];
  if (entry.version !== pin)
    return [
      toolchainFinding(
        "D8",
        `mise.lock locks bun@${entry.version} on ${platform}, and mise.toml pins ${pin}.`,
      ),
    ];
  if (entry.provenance === null || entry.provenance === "none")
    return [
      toolchainFinding(
        "D9",
        hasPlatformUrl
          ? `mise.lock lacks a checksum for bun@${pin} on ${platform}.`
          : missing,
      ),
    ];
  const realProblems = entry.problems.filter(
    (problem) => !(hasPlatformUrl && BUN_LOCKED_URL_QUIRK.test(problem)),
  );
  return realProblems.length > 0
    ? [
        toolchainFinding(
          "D9",
          `mise.lock has a problem for bun@${pin} on ${platform}: ${realProblems[0]}.`,
        ),
      ]
    : [];
}

export function judgeLockEntries(
  entries: readonly LockCheckEntry[],
  pin: BunVersion,
  platformsWithUrl: ReadonlySet<string>,
): readonly ToolchainFinding[] {
  const mismatch = entries.find(
    (entry) =>
      entry.platform === null ||
      entry.problems.some((problem) =>
        problem.includes("is not in the lockfile"),
      ),
  );
  if (mismatch !== undefined)
    return [
      toolchainFinding(
        "D8",
        `mise.lock does not lock bun@${pin} (${mismatch.problems[0] ?? "version mismatch"}).`,
      ),
    ];
  return checkedLockPlatforms(entries).flatMap((platform) =>
    judgeLockRow(
      platform,
      entries.find((item) => item.tool === "bun" && item.platform === platform),
      pin,
      platformsWithUrl.has(platform),
    ),
  );
}

export type ReadBunSupportFloorResult =
  | {
      readonly ok: true;
      readonly supportFloor: BunSupportFloor;
      readonly minBun: BunVersion;
      readonly range: BunSupportRange;
    }
  | {
      readonly ok: false;
      readonly reason: "missing" | "not-range" | "malformed" | "unreadable";
      readonly raw?: string | undefined;
      readonly detail: string;
      readonly repair?: string | undefined;
    };

function ownField(value: unknown, key: string): unknown {
  return typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

function hasParsedRange(
  _value: string,
  range: BunSupportRange | undefined,
): _value is BunSupportFloor {
  return range !== undefined;
}

export function unreadableFileFinding(
  id: ToolchainDiagnosticId,
  file: string,
  reason: string,
): ToolchainFinding {
  const spec = TOOLCHAIN_DIAGNOSTICS[id];
  return {
    id,
    severity: "FAIL",
    check: spec.check,
    detail: `${id}: ${file} could not be read (${reason}). Repair: ${unreadableFileRepair(file)}`,
  };
}

export function readPackageJsonSupportFloor(
  file: OptionalFileRead | string | null,
): ReadBunSupportFloorResult {
  if (file === null || (typeof file !== "string" && file.kind === "missing"))
    return {
      ok: false,
      reason: "missing",
      detail:
        "package.json is missing, so devEngines.packageManager.version has no Bun Support floor.",
    };
  if (typeof file !== "string" && file.kind === "unreadable")
    return {
      ok: false,
      reason: "unreadable",
      detail: `package.json could not be read (${file.reason}).`,
      repair: unreadableFileRepair("package.json"),
    };
  const text = typeof file === "string" ? file : file.content;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: "malformed",
      detail:
        "package.json is not valid JSON, so devEngines.packageManager.version cannot be read.",
    };
  }
  return readBunSupportFloor(parsed);
}

export function readBunSupportFloor(
  packageJson: unknown,
): ReadBunSupportFloorResult {
  const declared = ownField(
    ownField(packageJson, "devEngines"),
    "packageManager",
  );
  const managers: readonly unknown[] = Array.isArray(declared)
    ? declared
    : [declared];
  const bun = managers.find((manager) => ownField(manager, "name") === "bun");
  const version = ownField(bun, "version");
  const onFail = ownField(bun, "onFail");
  if (typeof version !== "string" || version === "" || onFail !== "error")
    return {
      ok: false,
      reason: "missing",
      detail:
        'package.json has no Bun Support floor in devEngines.packageManager.version (expected name "bun", version ">=<version>", onFail "error").',
    };
  if (!version.startsWith(FLOOR_PREFIX))
    return {
      ok: false,
      reason: "not-range",
      raw: version,
      detail: `package.json devEngines.packageManager.version is ${JSON.stringify(version)}, which must start with ">=" (for example ">=1.4.5").`,
    };
  const range = parseBunSupportRange(version);
  if (!hasParsedRange(version, range) || range === undefined)
    return {
      ok: false,
      reason: "malformed",
      raw: version,
      detail: `package.json devEngines.packageManager.version is ${JSON.stringify(version)}, which is not a valid ">=x.y.z" Support floor.`,
    };
  return {
    ok: true,
    supportFloor: version,
    minBun: range.minVersion,
    range,
  };
}
