import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  gitInNamesCheck,
  namesOnPaths,
  newNameProblems,
  readOptionalUtf8,
  readRecordedHits,
  recordedHitsFile,
  stagedNewPaths,
  stagedText,
  trackedFiles,
} from "./glossary.ts";
import {
  type ProseFileText,
  type ProseGateResult,
  workingProseFiles,
} from "./prose-gate.ts";
import {
  proseCheckFor,
  readRepositoryGlossary,
  readStagedGlossary,
  stagedProseFiles,
  writeProseOutcome,
} from "./repository-glossary.ts";
import { patchMoves, type RenamePair } from "./name-moves.ts";
import {
  againstNameWordProblems,
  givenNameWordProblems,
  stagedNameWordProblems,
} from "./name-words.ts";
import {
  holdsTestFile,
  parseRepository,
  readRepository,
  testFilePlaces,
} from "./repository.ts";
import { isWorkspaceRepository } from "./package-lister.ts";
import {
  droppedContentFiles,
  publicNameProblems,
  publicSurfaceFile,
  readPublicSurface,
  repositoryNamePaths,
  repositoryWorkspacePackages,
  workspacePackageProblems,
} from "./public-surface.ts";
import { type EntryRefusal, refusalOf, runEntry } from "./refusal-entry.ts";

const usage =
  "Usage: bun run check:names <path> [path ...] | --staged | --tool-call | --against <revision>";

class UsageError extends Error {}

const namesRefusal: EntryRefusal = {
  check: "check:names",
  repair:
    "correct what the message names, then run bun run check:names again from the repository root.",
  exitCode: 2,
  causeWithRepair: "as-is",
};

export type Environment = {
  readonly root: string;
  readonly cwd: string;
  readonly stdin: () => Promise<string>;
};

export type NamesCheckResult = {
  readonly stderr: string;
  readonly code: number;
};

type TextOf = (path: string) => string;

type CheckOutcome = {
  readonly problems: string[];
  readonly warnings: string[];
};

function contentPathsAt(root: string, staged: boolean): readonly string[] {
  const raw = staged
    ? gitInNamesCheck(root, ["cat-file", "-e", `:${publicSurfaceFile}`])
        .exitCode === 0
      ? stagedText(root, publicSurfaceFile)
      : undefined
    : readOptionalUtf8(join(root, publicSurfaceFile));
  return raw === undefined ? [] : (readPublicSurface(raw).contentPaths ?? []);
}

function proseResultFor(
  root: string,
  files: readonly ProseFileText[],
  staged: boolean,
  includeStale: boolean,
  includeWarnings: boolean,
): ProseGateResult {
  if (files.length === 0 && !includeStale)
    return { refusals: [], warnings: [] };
  return proseCheckFor(
    root,
    files,
    staged,
    contentPathsAt(root, staged),
    includeStale,
    includeWarnings,
  );
}

function problemsGiven(
  root: string,
  textOf: TextOf,
  names: readonly string[],
  staged = false,
): string[] {
  return newNameProblems(
    names,
    staged ? readStagedGlossary(root) : readRepositoryGlossary(root),
    readRecordedHits(textOf(recordedHitsFile)),
  );
}

function workspaceTestDestination(
  packages: readonly string[],
  name: string,
): string {
  const owner = packages.find((pkg) => name.startsWith(`${pkg}/`));
  if (owner !== undefined) return `${owner}/tests/`;
  const [first] = packages;
  return first !== undefined
    ? `a Workspace package's tests/ folder (for example ${first}/tests/)`
    : "a Workspace package's tests/ folder";
}

function rootFolderProblem(
  name: string,
  nameSet: ReadonlySet<string>,
): string | undefined {
  if (name === "src" || (name.startsWith("src/") && !nameSet.has("src")))
    return `${name} is under a root src/ folder in a Workspace repository, where source files live inside Workspace packages. Repair: move it under a Workspace package's src/ folder. Done when bun run check:names --staged passes.`;
  if (
    name === "tests" ||
    (name.startsWith("tests/") &&
      !name.endsWith(".test.ts") &&
      !nameSet.has("tests"))
  )
    return `${name} is under a root tests/ folder in a Workspace repository, where test files live inside Workspace packages. Repair: move it under a Workspace package's tests/ folder. Done when bun run check:names --staged passes.`;
  return undefined;
}

function workspacePlacementProblem(
  name: string,
  packages: readonly string[],
  nameSet: ReadonlySet<string>,
): string | undefined {
  const rootProblem = rootFolderProblem(name, nameSet);
  if (rootProblem !== undefined) return rootProblem;
  if (!name.endsWith(".test.ts")) return undefined;
  if (packages.some((pkg) => name.startsWith(`${pkg}/tests/`)))
    return undefined;
  const destination = workspaceTestDestination(packages, name);
  return `${name} is a test file outside every Workspace package's tests/ folder. Repair: move it into ${destination}. Done when bun run check:names --staged passes.`;
}

function workspacePlacementProblems(
  packages: readonly string[],
  names: readonly string[],
): string[] {
  const nameSet = new Set(names);
  return names.flatMap((name) => {
    const problem = workspacePlacementProblem(name, packages, nameSet);
    return problem === undefined ? [] : [problem];
  });
}

function placementProblems(
  tree: string,
  names: readonly string[],
  staged = false,
): string[] {
  const packages = repositoryWorkspacePackages(tree, staged);
  if (isWorkspaceRepository(packages))
    return workspacePlacementProblems(packages, names);
  const hasStagedRepository =
    staged &&
    gitInNamesCheck(tree, ["cat-file", "-e", ":repository.json"]).exitCode ===
      0;
  if (!hasStagedRepository && !existsSync(join(tree, "repository.json")))
    return [];
  const { testAreas } = hasStagedRepository
    ? parseRepository(stagedText(tree, "repository.json"))
    : readRepository(tree);
  const places = testFilePlaces(testAreas).join(", ");
  return names
    .filter(
      (name) =>
        name.startsWith("tests/") &&
        name.endsWith(".test.ts") &&
        !testAreas.some((area) => holdsTestFile(area, name)),
    )
    .map(
      (name) =>
        `${name} is a test file outside the folders repository.json gives test files. Repair: move it into one of ${places}, or add its folder to testAreas. Done when bun run check:names ${name} passes.`,
    );
}

async function problemsIn(
  tree: string,
  names: readonly string[],
  moves?: readonly RenamePair[],
): Promise<CheckOutcome> {
  const prose = proseResultFor(
    tree,
    workingProseFiles(tree, names),
    false,
    false,
    true,
  );
  return {
    problems: [
      ...problemsGiven(
        tree,
        (path) => readFileSync(join(tree, path), "utf8"),
        repositoryNamePaths(tree, false, names, "HEAD"),
      ),
      ...placementProblems(tree, names),
      ...workspacePackageProblems(tree, false),
      ...(await publicNameProblems(
        tree,
        false,
        names.filter((path) => existsSync(join(tree, path))),
      )),
      ...(await givenNameWordProblems(tree, names, moves)),
      ...prose.refusals,
    ],
    warnings: prose.warnings,
  };
}

async function stagedProblems(root: string): Promise<CheckOutcome> {
  const names = repositoryNamePaths(
    root,
    true,
    namesOnPaths([
      ...stagedNewPaths(root),
      ...droppedContentFiles(root, true, "HEAD"),
    ]),
    "HEAD",
  );
  const prose = proseResultFor(root, stagedProseFiles(root), true, false, true);
  return {
    problems: [
      ...problemsGiven(root, (path) => stagedText(root, path), names, true),
      ...placementProblems(root, names, true),
      ...workspacePackageProblems(root, true),
      ...(await publicNameProblems(root, true)),
      ...(await stagedNameWordProblems(root)),
      ...prose.refusals,
    ],
    warnings: prose.warnings,
  };
}

function pathWithin(tree: string, absolute: string): string | undefined {
  const path = relative(tree, absolute);
  return /^(?:\.\.(?:\/|$)|\/|$)/.test(path) ? undefined : path;
}

function givenPath(root: string, cwd: string, arg: string): string {
  const path = pathWithin(root, resolve(cwd, arg));
  if (path === undefined)
    throw new UsageError(`${arg} is outside this repository.`);
  return path;
}

function givenPaths(
  root: string,
  cwd: string,
  args: readonly string[],
): string[] {
  const option = args.find((arg) => arg.startsWith("--"));
  if (option !== undefined)
    throw new Error(`Unknown option "${option}". Repair: ${usage}.`);
  return args.map((arg) => givenPath(root, cwd, arg));
}

function owningTree(path: string): string | undefined {
  const folder = dirname(path);
  if (existsSync(join(folder, ".git"))) return folder;
  return folder === path ? undefined : owningTree(folder);
}

function hasNamesCheck(tree: string): boolean {
  return (
    existsSync(join(tree, "GLOSSARY.md")) &&
    existsSync(join(tree, recordedHitsFile))
  );
}

function sameTree(one: string, other: string): boolean {
  return realpathSync(one) === realpathSync(other);
}

async function problemsCreating(
  root: string,
  file: string,
  movesIn?: (tree: string) => readonly RenamePair[],
): Promise<CheckOutcome> {
  const tree = owningTree(file);
  const own =
    tree === undefined
      ? pathWithin(root, file) !== undefined
      : sameTree(tree, root);
  if (own && !hasNamesCheck(root))
    throw new Error(
      `names check: ${root} has no GLOSSARY.md or no ${recordedHitsFile}, so it cannot judge the names this call creates. Repair: restore both with git restore GLOSSARY.md ${recordedHitsFile}.`,
    );
  if (tree === undefined || !hasNamesCheck(tree))
    return { problems: [], warnings: [] };
  return problemsIn(
    tree,
    namesOnPaths([relative(tree, file)]).filter(
      (name) => !existsSync(join(tree, name)),
    ),
    movesIn?.(tree),
  );
}

function ownFields(value: unknown): Map<string, unknown> {
  return new Map(
    typeof value === "object" && value !== null ? Object.entries(value) : [],
  );
}

type CallReader = {
  readonly field: string;
  readonly created: (value: string) => string[];
};

const callReaders = new Map<unknown, CallReader>([
  ["Write", { field: "file_path", created: (filePath) => [filePath] }],
  [
    "apply_patch",
    {
      field: "command",
      created: (patch) =>
        [...patch.matchAll(/^\*\*\* (?:Add File|Move to): (.+?)\s*$/gm)].map(
          ([, path = ""]) => path,
        ),
    },
  ],
]);

function createdPaths(tool: unknown, input: Map<string, unknown>): string[] {
  const reader = callReaders.get(tool);
  if (reader === undefined)
    throw new Error(
      `--tool-call reads a Write call's file_path and an apply_patch call's command, not a ${String(tool)} call. Repair: wire the names check hook to those two tools.`,
    );
  const value = input.get(reader.field);
  if (typeof value !== "string")
    throw new Error(
      `--tool-call got a ${String(tool)} call whose tool_input has no string ${reader.field}, so it cannot tell which names the call creates. Repair: pass the tool call as the hook receives it.`,
    );
  return reader.created(value);
}

async function toolCallProblems(
  hookInput: string,
  root: string,
  fallbackCwd: string,
): Promise<CheckOutcome> {
  const call = ownFields(JSON.parse(hookInput));
  const cwd = call.get("cwd");
  const from =
    typeof cwd === "string" ? resolve(fallbackCwd, cwd) : fallbackCwd;
  const tool = call.get("tool_name");
  const input = ownFields(call.get("tool_input"));
  const movesIn = (tree: string) => patchMoves(tool, input, from, tree);
  const outcomes = await Promise.all(
    createdPaths(tool, input).map((path) =>
      problemsCreating(root, resolve(from, path), movesIn),
    ),
  );
  const prose = writeProseOutcome(
    tool,
    input,
    from,
    owningTree,
    hasNamesCheck,
    contentPathsAt,
  );
  return {
    problems: [...outcomes.flatMap((o) => o.problems), ...prose.refusals],
    warnings: [...outcomes.flatMap((o) => o.warnings), ...prose.warnings],
  };
}

type Mode = (environment: Environment) => Promise<CheckOutcome>;

const modes = new Map<string, Mode>([
  ["--staged", ({ root }) => stagedProblems(root)],
  [
    "--tool-call",
    async ({ root, cwd, stdin }) => toolCallProblems(await stdin(), root, cwd),
  ],
]);

async function problemsFor(
  args: readonly string[],
  environment: Environment,
): Promise<CheckOutcome> {
  const [first, ...rest] = args;
  if (first === undefined)
    throw new UsageError("Give at least one path, --staged or --tool-call.");
  if (first === "--against") {
    const [revision, ...extra] = rest;
    if (revision === undefined || revision.startsWith("--") || extra.length > 0)
      throw new UsageError("--against takes one revision.");
    const { recordedAdditionProblems, recordedListFiles } = await import(
      "./glossary-additions.ts"
    );
    const knownLists = new Set(recordedListFiles);
    const prose = proseResultFor(
      environment.root,
      workingProseFiles(environment.root, trackedFiles(environment.root)),
      false,
      true,
      false,
    );
    return {
      problems: [
        ...recordedAdditionProblems(environment.root, revision, (path) =>
          knownLists.has(path) && existsSync(join(environment.root, path))
            ? readFileSync(join(environment.root, path), "utf8")
            : undefined,
        ),
        ...workspacePackageProblems(environment.root, false),
        ...(await publicNameProblems(environment.root, false, undefined, true)),
        ...(await againstNameWordProblems(environment.root, revision)),
        ...prose.refusals,
      ],
      warnings: [],
    };
  }
  const mode = modes.get(first);
  if (mode === undefined)
    return Promise.resolve(
      problemsIn(
        environment.root,
        namesOnPaths(givenPaths(environment.root, environment.cwd, args)),
      ),
    );
  if (rest.length > 0) throw new UsageError(`${first} takes no path.`);
  return mode(environment);
}

export async function runNamesCheck(
  args: readonly string[],
  environment: Environment,
): Promise<NamesCheckResult> {
  try {
    const outcome = await problemsFor(args, environment);
    const problems = new Set(outcome.problems);
    const lines = [...problems, ...new Set(outcome.warnings)];
    return {
      stderr: lines.map((line) => `${line}\n`).join(""),
      code: problems.size > 0 ? 1 : 0,
    };
  } catch (error) {
    return {
      stderr:
        error instanceof UsageError
          ? `${usage}. ${error.message}\n`
          : `${refusalOf(error, namesRefusal)}\n`,
      code: 2,
    };
  }
}

if (import.meta.main)
  await runEntry(namesRefusal, async () => {
    const { stderr, code } = await runNamesCheck(process.argv.slice(2), {
      root: join(import.meta.dir, ".."),
      cwd: process.cwd(),
      stdin: () => Bun.stdin.text(),
    });
    process.stderr.write(stderr);
    return code;
  });
