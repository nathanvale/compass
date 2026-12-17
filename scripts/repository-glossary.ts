import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  duplicateTermProblems,
  glossaryContractProblems,
  glossaryFilesFor,
  mapFile,
} from "./glossary-map.ts";
import {
  type Glossary,
  gitInNamesCheck,
  gitNames,
  nearestFolder,
  type RecordedHit,
  readGlossary,
  readOptionalUtf8,
  stagedText,
  trackedFiles,
} from "./glossary.ts";
import {
  isProsePath,
  type ProseFileText,
  type ProseGateResult,
  proseProblemsIn,
  proseVocabularyList,
} from "./prose-gate.ts";
import { avoidProblem, matchesSurface, usePattern } from "./surface-match.ts";

export const recordedProseHitsFile = proseVocabularyList.file;

export function readRecordedProseHits(text: string): RecordedHit[] {
  const parsed: unknown = JSON.parse(text);
  const hits: unknown =
    typeof parsed === "object" && parsed !== null
      ? new Map(Object.entries(parsed)).get("hits")
      : undefined;
  if (!Array.isArray(hits))
    throw new Error(
      `${recordedProseHitsFile} has no "hits" array. Repair: add "hits": [] at its top level.`,
    );
  return hits.map((entry: unknown, index) => {
    const own = new Map<string, unknown>(
      typeof entry === "object" && entry !== null ? Object.entries(entry) : [],
    );
    const path = own.get("path");
    const word = own.get("word");
    const reason = own.get("reason");
    if (
      typeof path !== "string" ||
      path === "" ||
      typeof word !== "string" ||
      word === "" ||
      typeof reason !== "string" ||
      reason === ""
    )
      throw new Error(
        `${recordedProseHitsFile}: hits[${index}] needs a non-empty path, word and reason. Repair: write each one as a non-empty string.`,
      );
    return { path, word, reason };
  });
}

function optionalStagedText(root: string, path: string): string | undefined {
  const listed = gitInNamesCheck(root, [
    "ls-files",
    "--stage",
    "-z",
    "--",
    path,
  ]);
  if (listed.exitCode !== 0)
    throw new Error(`git ls-files failed: ${listed.stderr.toString().trim()}`);
  return listed.stdout.toString() === "" ? undefined : stagedText(root, path);
}

function mergeTermMaps(
  maps: readonly ReadonlyMap<string, readonly string[]>[],
): Map<string, readonly string[]> {
  const merged = new Map<string, readonly string[]>();
  for (const map of maps)
    for (const [word, names] of map)
      merged.set(word, [...new Set([...(merged.get(word) ?? []), ...names])]);
  return merged;
}

function joinGlossaries(glossaries: readonly Glossary[]): Glossary {
  return {
    terms: glossaries.flatMap((glossary) => glossary.terms),
    qualify: glossaries.flatMap((glossary) => glossary.qualify),
    qualifyTerms: mergeTermMaps(
      glossaries.map((glossary) => glossary.qualifyTerms),
    ),
    avoidTerms: mergeTermMaps(
      glossaries.map((glossary) => glossary.avoidTerms),
    ),
  };
}

function readMappedGlossary(
  textOf: (path: string) => string,
  optionalTextOf: (path: string) => string | undefined,
  tracked: () => readonly string[] | undefined,
): Glossary {
  const map = optionalTextOf(mapFile);
  const loaded = glossaryFilesFor(optionalTextOf).map((path) => ({
    path,
    text: textOf(path),
  }));
  const problems =
    map === undefined
      ? duplicateTermProblems(loaded)
      : glossaryContractProblems(map, loaded, tracked());
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return joinGlossaries(
    loaded.map(({ path, text }) => readGlossary(text, path)),
  );
}

export function readGlossaryFrom(
  optionalTextOf: (path: string) => string | undefined,
  tracked: () => readonly string[] | undefined = () => undefined,
): Glossary {
  return readMappedGlossary(
    (path) => {
      const text = optionalTextOf(path);
      if (text === undefined)
        throw new Error(
          `${mapFile} points to ${path}, which does not exist. Repair: correct the link, or remove its row.`,
        );
      return text;
    },
    optionalTextOf,
    tracked,
  );
}

export function readRepositoryGlossary(root: string): Glossary {
  return readGlossaryFrom(
    (path) => readOptionalUtf8(join(root, path)),
    () => (existsSync(join(root, ".git")) ? trackedFiles(root) : undefined),
  );
}

export function readStagedGlossary(root: string): Glossary {
  return readMappedGlossary(
    (path) => stagedText(root, path),
    (path) => optionalStagedText(root, path),
    () => trackedFiles(root, true),
  );
}

export function stagedProseFiles(root: string): ProseFileText[] {
  const listed = gitInNamesCheck(root, [
    "diff",
    "--cached",
    "--name-only",
    "--diff-filter=ACMR",
    "-z",
  ]);
  if (listed.exitCode !== 0)
    throw new Error(
      `git diff --cached --name-only --diff-filter=ACMR failed: ${listed.stderr.toString().trim()}`,
    );
  return gitNames(
    listed.stdout,
    "git diff --cached --name-only --diff-filter=ACMR",
  )
    .split("\0")
    .filter((path) => path !== "" && isProsePath(path))
    .map((path) => ({ path, text: stagedText(root, path) }));
}

export function proseCheckFor(
  root: string,
  files: readonly ProseFileText[],
  staged: boolean,
  contentPaths: readonly string[],
  includeStale: boolean,
  includeWarnings: boolean,
): ProseGateResult {
  if (files.length === 0 && !includeStale)
    return { refusals: [], warnings: [] };
  const glossary = staged
    ? readStagedGlossary(root)
    : readRepositoryGlossary(root);
  const rawRecorded = staged
    ? optionalStagedText(root, recordedProseHitsFile)
    : readOptionalUtf8(join(root, recordedProseHitsFile));
  return proseProblemsIn(
    files,
    glossary,
    rawRecorded === undefined ? [] : readRecordedProseHits(rawRecorded),
    {
      patternOf: usePattern,
      nearestFolderOf: (path) => nearestFolder(path, glossary),
      formatAvoid: (source, terms) => avoidProblem(source, terms, "replace"),
      recordedFile: recordedProseHitsFile,
      contentPaths,
      matchesContentPath: matchesSurface,
      includeStale,
      includeWarnings,
    },
  );
}

export function writeProseOutcome(
  tool: unknown,
  input: Map<string, unknown>,
  from: string,
  owningTree: (path: string) => string | undefined,
  hasNamesCheck: (tree: string) => boolean,
  contentPathsAt: (root: string, staged: boolean) => readonly string[],
): ProseGateResult {
  const empty: ProseGateResult = { refusals: [], warnings: [] };
  const content = input.get("content");
  const filePath = input.get("file_path");
  if (
    tool !== "Write" ||
    typeof content !== "string" ||
    typeof filePath !== "string"
  )
    return empty;
  const resolved = resolve(from, filePath);
  const tree = owningTree(resolved);
  const rel = tree === undefined ? "" : relative(tree, resolved);
  if (tree === undefined || !hasNamesCheck(tree) || !isProsePath(rel))
    return empty;
  return proseCheckFor(
    tree,
    [{ path: rel, text: content }],
    false,
    contentPathsAt(tree, false),
    false,
    true,
  );
}
