export const publicSurfaceFile =
  "tests/template/names-check/public-surface.json";

export type PublicSurface = {
  readonly exports: readonly string[];
  readonly consumedExports: readonly string[];
  readonly importers: readonly string[];
  readonly templateDeclarations?: readonly string[];
  readonly templatePaths?: readonly string[];
  readonly recordedLists?: readonly string[];
};

export function matchesSurface(
  path: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => new Bun.Glob(pattern).match(path));
}
