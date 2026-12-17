import { lstatSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { gitInNamesCheck, gitNames } from "./glossary.ts";
import { type ContentPath, matchesSurface } from "./surface-match.ts";

export type PathItem = {
  readonly path: string;
  readonly isFile: boolean;
};

export type RenamePair = {
  readonly from: string;
  readonly to: string;
};

function recordStatus(
  status: string,
  first: string,
  second: string,
  added: string[],
  renames: RenamePair[],
): void {
  if (status.startsWith("R")) renames.push({ from: first, to: second });
  else if (status.startsWith("A")) added.push(first);
  else if (status.startsWith("C")) added.push(second);
}

export function parseNameStatus(fields: readonly string[]): {
  added: string[];
  renames: RenamePair[];
} {
  const added: string[] = [];
  const renames: RenamePair[] = [];
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] ?? "";
    const hasSecond = status.startsWith("R") || status.startsWith("C");
    const first = fields[index + 1] ?? "";
    const second = fields[index + 2] ?? "";
    recordStatus(status, first, second, added, renames);
    index += hasSecond ? 3 : 2;
  }
  return { added, renames };
}

export function keptByRenames(renames: readonly RenamePair[]): Set<string> {
  const kept = new Set<string>();
  for (const { from, to } of renames) {
    const fromParts = from.split("/");
    const toParts = to.split("/");
    const fromFolders = new Set(fromParts.slice(0, -1));
    if (fromParts.at(-1) === toParts.at(-1)) kept.add(to);
    for (let end = 1; end < toParts.length; end += 1) {
      if (fromFolders.has(toParts[end - 1] ?? ""))
        kept.add(toParts.slice(0, end).join("/"));
    }
  }
  return kept;
}

function itemsFromFiles(files: readonly string[]): PathItem[] {
  const items = new Map<string, boolean>();
  for (const file of files) {
    const parts = file.split("/");
    for (let end = 1; end <= parts.length; end += 1) {
      const path = parts.slice(0, end).join("/");
      const isFile = end === parts.length;
      if (!items.has(path) || !isFile) items.set(path, isFile);
    }
  }
  return [...items].map(([path, isFile]) => ({ path, isFile }));
}

export function newPathItems(
  added: readonly string[],
  renames: readonly RenamePair[],
  earlier: ReadonlySet<string>,
): PathItem[] {
  return itemsFromFiles([...added, ...renames.map(({ to }) => to)]).filter(
    ({ path }) => !earlier.has(path),
  );
}

function pathInside(tree: string, absolute: string): string | undefined {
  const path = relative(tree, absolute);
  return /^(?:\.\.(?:\/|$)|\/|$)/.test(path) ? undefined : path;
}

export function patchMoves(
  tool: unknown,
  input: ReadonlyMap<string, unknown>,
  from: string,
  tree: string,
): RenamePair[] {
  if (tool !== "apply_patch") return [];
  const patch = input.get("command");
  if (typeof patch !== "string") return [];
  const moves: RenamePair[] = [];
  let updated: string | undefined;
  for (const line of patch.split("\n")) {
    const updateMatch = /^\*\*\* Update File: (.+?)\s*$/.exec(line);
    if (updateMatch !== null) {
      updated = updateMatch[1];
      continue;
    }
    const moveMatch = /^\*\*\* Move to: (.+?)\s*$/.exec(line);
    if (moveMatch !== null && updated !== undefined) {
      const fromPath = pathInside(tree, resolve(from, updated));
      const toPath = pathInside(tree, resolve(from, moveMatch[1] ?? ""));
      if (fromPath !== undefined && toPath !== undefined)
        moves.push({ from: fromPath, to: toPath });
      updated = undefined;
      continue;
    }
    if (line.startsWith("*** ")) updated = undefined;
  }
  return moves;
}

function foldersAbove(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, end) => parts.slice(0, end + 1).join("/"));
}

const noteMode = "100644";

function indexModes(root: string): ReadonlyMap<string, string> {
  const listed = gitInNamesCheck(root, ["ls-files", "--stage", "-z"]);
  if (listed.exitCode !== 0)
    throw new Error(
      `git ls-files --stage failed: ${listed.stderr.toString().trim()} Repair: run git status to repair the index, then run the names check again.`,
    );
  return new Map(
    gitNames(listed.stdout, "git ls-files --stage")
      .split("\0")
      .filter((entry) => entry !== "")
      .map((entry) => [
        entry.slice(entry.indexOf("\t") + 1),
        entry.slice(0, entry.indexOf(" ")),
      ]),
  );
}

export function regularFileTest(
  root: string,
  staged: boolean,
): (path: string) => boolean {
  if (!staged)
    return (path) => {
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
      return stat === undefined || (stat.isFile() && (stat.mode & 0o111) === 0);
    };
  let modes: ReadonlyMap<string, string> | undefined;
  return (path) => {
    modes ??= indexModes(root);
    return modes.get(path) === noteMode;
  };
}

export type ContentPolicy = {
  readonly contentPaths: readonly ContentPath[];
  readonly earlierContentPaths: readonly ContentPath[];
  readonly isRegularFile: (path: string) => boolean;
};

function withoutContentNames(
  paths: readonly string[],
  { contentPaths, isRegularFile }: ContentPolicy,
): string[] {
  if (contentPaths.length === 0) return [...paths];
  const folders = new Set(paths.flatMap(foldersAbove));
  const skipped = new Set(
    paths
      .filter(
        (path) =>
          !folders.has(path) &&
          matchesSurface(path, contentPaths) &&
          isRegularFile(path),
      )
      .flatMap((path) => [path, ...foldersAbove(path)]),
  );
  return paths.filter((path) => !skipped.has(path));
}

function contentRoot(path: string): string {
  return (path.split("/")[0] ?? "").toLowerCase();
}

export function judgedNames(
  paths: readonly string[],
  policy: ContentPolicy,
  renamed: ReadonlySet<string>,
): string[] {
  const judged = withoutContentNames(paths, policy);
  const roots = new Set(
    [...policy.contentPaths, ...policy.earlierContentPaths].map(contentRoot),
  );
  const above = judged.flatMap((path) =>
    roots.has(contentRoot(path)) ? foldersAbove(path) : [],
  );
  return [...new Set([...judged, ...above])].filter(
    (path) => !renamed.has(path),
  );
}
