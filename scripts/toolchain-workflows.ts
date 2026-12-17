import { join } from "node:path";
import {
  compareVersions,
  LOCK_COMMAND,
  type MiseVersion,
  type MiseVersionResult,
} from "./mise-adapter.ts";
import {
  toolchainFinding,
  type ToolchainFinding,
  unreadableFileFinding,
} from "./toolchain-diagnostics.ts";
import {
  isFolder,
  loadBoundedFiles,
  readBoundedUtf8,
} from "./toolchain-files.ts";

export { readBoundedUtf8 };

export function judgeMiseVersion(
  version: MiseVersionResult,
  minVersion: MiseVersion,
): readonly ToolchainFinding[] | "ready" {
  switch (version.kind) {
    case "missing":
      return [toolchainFinding("D1", "mise is not installed on PATH.")];
    case "invalid-version":
      return [
        toolchainFinding(
          "D24",
          `mise --version output "${version.firstLine}" cannot be read as a version.`,
        ),
      ];
    case "timed-out":
      return [
        toolchainFinding(
          "D25",
          `${version.command} timed out after ${String(version.limitMilliseconds)} ms.`,
        ),
      ];
    case "exited":
      return [
        toolchainFinding(
          "D24",
          `mise --version exited ${String(version.exitCode)} (${version.stderrFirstLine}).`,
        ),
      ];
    case "ok":
      return compareVersions(version.version, minVersion) < 0
        ? [
            toolchainFinding(
              "D2",
              `found mise ${version.version}, required at least ${minVersion}; lock checks skipped.`,
            ),
          ]
        : "ready";
    default: {
      const unhandled: never = version;
      return unhandled;
    }
  }
}

export type WorkflowFile = {
  readonly file: string;
  readonly content: string;
  readonly readError?: string | undefined;
};

type WorkflowStep = Record<string, unknown>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalarText(value: unknown): string | undefined {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return String(value);
  return undefined;
}

function stepLabel(step: WorkflowStep, index: number): string {
  return (
    scalarText(step.name) ?? scalarText(step.id) ?? `#${String(index + 1)}`
  );
}

function extractSteps(container: unknown): readonly WorkflowStep[] {
  if (!isRecord(container) || !Array.isArray(container.steps)) return [];
  return container.steps.filter(isRecord);
}

function workflowJobs(
  file: string,
  document: Record<string, unknown>,
): readonly (readonly [string, readonly WorkflowStep[]])[] {
  if (file.startsWith(".github/actions/"))
    return [["composite action", extractSteps(document.runs)]];
  if (!isRecord(document.jobs)) return [];
  return Object.entries(document.jobs).map(([jobName, body]) => [
    jobName,
    extractSteps(body),
  ]);
}

function checkMiseActionInputs(
  where: string,
  step: WorkflowStep,
  minVersion: MiseVersion,
): readonly ToolchainFinding[] {
  const findings: ToolchainFinding[] = [];
  const uses = scalarText(step.uses) ?? "";
  if (uses !== "jdx/mise-action@v5")
    findings.push(
      toolchainFinding(
        "D12",
        `${where} uses ${uses} instead of jdx/mise-action@v5.`,
      ),
    );
  const inputs = isRecord(step.with) ? step.with : {};
  const version = scalarText(inputs.version);
  if (version === undefined)
    findings.push(
      toolchainFinding("D12", `${where} leaves mise-action version unpinned.`),
    );
  else if (version !== minVersion)
    findings.push(
      toolchainFinding(
        "D12",
        `${where} sets mise-action version ${version}, expected ${minVersion}.`,
      ),
    );
  if (inputs.cache !== false)
    findings.push(
      toolchainFinding("D12", `${where} must set cache: false on mise-action.`),
    );
  return findings;
}

function isValidD15Followup(
  id: string,
  nextStep: WorkflowStep | undefined,
): boolean {
  if (nextStep === undefined) return false;
  const nextIf = scalarText(nextStep.if) ?? "";
  const nextRun = scalarText(nextStep.run) ?? "";
  return (
    nextIf.includes("failure()") &&
    nextIf.includes(`steps.${id}.outcome == 'failure'`) &&
    nextRun.includes("D15") &&
    nextRun.includes(LOCK_COMMAND)
  );
}

function checkD15Step(
  where: string,
  step: WorkflowStep,
  nextStep: WorkflowStep | undefined,
): readonly ToolchainFinding[] {
  const id = scalarText(step.id);
  if (id === undefined || id === "")
    return [
      toolchainFinding("D15", `${where} has no id for its D15 failure step.`),
    ];
  if (!isValidD15Followup(id, nextStep))
    return [
      toolchainFinding(
        "D15",
        `${where} is not followed by a D15 failure reporting step for steps.${id}.outcome.`,
      ),
    ];
  return [];
}

function judgeStep(
  where: string,
  step: WorkflowStep,
  nextStep: WorkflowStep | undefined,
  minVersion: MiseVersion,
): {
  readonly findings: readonly ToolchainFinding[];
  readonly isMise: boolean;
} {
  const findings: ToolchainFinding[] = [];
  const uses = scalarText(step.uses);
  const inputs = isRecord(step.with) ? step.with : {};
  if (uses?.startsWith("oven-sh/setup-bun") === true)
    findings.push(toolchainFinding("D12", `${where} uses ${uses}.`));
  if (
    Object.hasOwn(inputs, "bun-version") ||
    Object.hasOwn(inputs, "bun-version-file")
  )
    findings.push(toolchainFinding("D12", `${where} names a Bun version.`));
  const isMise = uses?.startsWith("jdx/mise-action") === true;
  if (isMise) {
    findings.push(...checkMiseActionInputs(where, step, minVersion));
    findings.push(...checkD15Step(where, step, nextStep));
  }
  return { findings, isMise };
}

type ParsedWorkflowYaml =
  | { readonly ok: true; readonly document: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string };

function firstErrorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0]?.trim() ?? message;
}

function parseWorkflowYaml(content: string): ParsedWorkflowYaml {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(content);
  } catch (error) {
    return {
      ok: false,
      reason: `is not valid YAML (${firstErrorLine(error)})`,
    };
  }
  if (!isRecord(parsed))
    return { ok: false, reason: "root value must be a YAML mapping" };
  return { ok: true, document: parsed };
}

function checkWorkflowDocument(
  file: string,
  document: Record<string, unknown>,
  minVersion: MiseVersion,
): {
  readonly findings: readonly ToolchainFinding[];
  readonly miseSteps: number;
} {
  const findings: ToolchainFinding[] = [];
  let miseSteps = 0;
  for (const [jobName, steps] of workflowJobs(file, document)) {
    for (const [index, step] of steps.entries()) {
      const where = `${file} job ${jobName} step ${stepLabel(step, index)}`;
      const checked = judgeStep(where, step, steps[index + 1], minVersion);
      if (checked.isMise) miseSteps += 1;
      findings.push(...checked.findings);
    }
  }
  return { findings, miseSteps };
}

export function checkWorkflowFiles(
  workflows: readonly WorkflowFile[],
  minVersion: MiseVersion,
): readonly ToolchainFinding[] {
  if (workflows.length === 0) return [];
  const findings: ToolchainFinding[] = [];
  let validWorkflowCount = 0;
  let miseStepCount = 0;
  for (const { file, content, readError } of workflows) {
    if (readError !== undefined) {
      findings.push(unreadableFileFinding("D27", file, readError));
      continue;
    }
    const parsed = parseWorkflowYaml(content);
    if (!parsed.ok) {
      findings.push(toolchainFinding("D27", `${file} ${parsed.reason}.`));
      continue;
    }
    validWorkflowCount += 1;
    const checked = checkWorkflowDocument(file, parsed.document, minVersion);
    miseStepCount += checked.miseSteps;
    findings.push(...checked.findings);
  }
  if (validWorkflowCount > 0 && miseStepCount === 0)
    findings.push(
      toolchainFinding(
        "D12",
        "no jdx/mise-action@v5 step found under .github/.",
      ),
    );
  return findings;
}

export async function loadWorkflowFiles(
  root: string,
): Promise<readonly WorkflowFile[]> {
  return await loadBoundedFiles(
    root,
    [".github/workflows/*.{yml,yaml}", ".github/actions/**/action.{yml,yaml}"],
    MAX_DRIFT_FILE_BYTES,
    { dot: true },
  );
}

export type BunfigFile = WorkflowFile;

const BUNFIG_PATTERNS = [
  "bunfig.toml",
  "packages/*/bunfig.toml",
  "generated-repository/**/bunfig.toml",
] as const;

export async function loadBunfigFiles(
  root: string,
): Promise<readonly BunfigFile[]> {
  return await loadBoundedFiles(root, BUNFIG_PATTERNS, MAX_DRIFT_FILE_BYTES, {
    skipNodeModules: true,
  });
}

function bunfigEnvCause(content: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(content);
  } catch {
    return "is not valid TOML, so Bun may read an env file.";
  }
  return isRecord(parsed) && parsed.env === false
    ? undefined
    : "does not set top-level env = false.";
}

export function checkBunfigFiles(
  files: readonly BunfigFile[],
): readonly ToolchainFinding[] {
  return files.flatMap((bunfig) => {
    if (bunfig.readError !== undefined)
      return [unreadableFileFinding("D26", bunfig.file, bunfig.readError)];
    const cause = bunfigEnvCause(bunfig.content);
    return cause === undefined
      ? []
      : [toolchainFinding("D26", `${bunfig.file} ${cause}`)];
  });
}

export async function checkBunfigs(
  root: string,
): Promise<readonly ToolchainFinding[]> {
  return checkBunfigFiles(await loadBunfigFiles(root));
}

const MAX_DRIFT_FILE_BYTES = 1_048_576;

const ALLOWED_BUN_VERSION_FIXTURES: readonly string[] = [
  "tests/fixtures/mise-contract/recording.json",
] as const;

const EXEMPT_DRIFT_FILES: ReadonlySet<string> = new Set([
  "mise.toml",
  "mise.lock",
  "package.json",
  "generated-repository/settings/package.json",
]);

const DRIFT_PATTERNS: readonly string[] = [
  ".agents/skills/**/*",
  "docs/**/*",
  "AGENTS.md",
  "CODING_STANDARDS.md",
  "GLOSSARY.md",
  ".github/workflows/*.{yml,yaml}",
  ".github/actions/**/*",
  "tests/fixtures/**/*",
] as const;

const BUN_VERSION_PATTERNS: readonly RegExp[] = [
  /\bbun@v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gi,
  /\boven\/bun:v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gi,
  /\bbun\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gi,
  /\bbun-version["']?\s*[:=]\s*["']?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gi,
  /\bMISE_BUN_VERSION\s*=\s*["']?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g,
  /^\s*bun\s*=\s*["']v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)["']/gm,
];

type BunVersionMatch = {
  readonly line: number;
  readonly version: string;
};

function findBunVersionLines(content: string): readonly BunVersionMatch[] {
  const matches: BunVersionMatch[] = [];
  for (const [index, text] of content.split(/\r?\n/).entries()) {
    const seen = new Set<string>();
    for (const pattern of BUN_VERSION_PATTERNS) {
      pattern.lastIndex = 0;
      for (const hit of text.matchAll(pattern)) {
        const version = hit[1];
        if (version !== undefined && !seen.has(version)) {
          seen.add(version);
          matches.push({ line: index + 1, version });
        }
      }
    }
  }
  return matches;
}

export type BunVersionDriftOptions = {
  readonly root: string;
  readonly allowedFixtures?: readonly string[] | undefined;
  readonly maxFileBytes?: number | undefined;
};

async function collectScanFiles(root: string): Promise<readonly string[]> {
  const files = new Set<string>();
  for (const pattern of DRIFT_PATTERNS) {
    for await (const file of new Bun.Glob(pattern).scan({
      cwd: root,
      dot: true,
      onlyFiles: false,
    })) {
      const normalized = file.replaceAll("\\", "/");
      if (!normalized.split("/").includes("node_modules"))
        files.add(normalized);
    }
  }
  return [...files].toSorted();
}

function judgeDriftFile(
  root: string,
  file: string,
  maxBytes: number,
): readonly ToolchainFinding[] {
  const read = readBoundedUtf8(join(root, file), maxBytes);
  if (read.kind === "binary" || read.kind === "directory") return [];
  if (read.kind === "too-large")
    return [
      toolchainFinding(
        "D11",
        `${file} (${String(read.size)} bytes) exceeds the ${String(maxBytes)}-byte drift scan limit.`,
      ),
    ];
  if (read.kind === "unreadable")
    return [
      toolchainFinding(
        "D11",
        `${file} could not be read during Bun version scan (${read.reason}).`,
      ),
    ];
  return findBunVersionLines(read.content).map((hit) =>
    toolchainFinding(
      "D11",
      `${file}:${String(hit.line)} names Bun ${hit.version} outside mise.toml, mise.lock, the Support floor, and the fixture allowlist.`,
    ),
  );
}

export async function checkBunVersionDrift(
  options: BunVersionDriftOptions,
): Promise<readonly ToolchainFinding[]> {
  if (!isFolder(options.root))
    return [
      toolchainFinding(
        "D11",
        `drift scan root ${options.root} does not exist or is not a directory.`,
      ),
    ];
  const maxBytes = options.maxFileBytes ?? MAX_DRIFT_FILE_BYTES;
  const allowed = new Set<string>([
    ...EXEMPT_DRIFT_FILES,
    ...ALLOWED_BUN_VERSION_FIXTURES,
    ...(options.allowedFixtures ?? []),
  ]);
  const findings: ToolchainFinding[] = [];
  for (const file of await collectScanFiles(options.root)) {
    if (!allowed.has(file))
      findings.push(...judgeDriftFile(options.root, file, maxBytes));
  }
  return findings;
}
