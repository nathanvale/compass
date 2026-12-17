import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export type SkippedTest = {
  readonly title: string;
  readonly reason: string | undefined;
};
export type ReportedFile = {
  readonly file: string;
  readonly tests: number;
  readonly skips: readonly SkippedTest[];
  readonly todos: readonly SkippedTest[];
};
export type TestRunReport =
  | {
      readonly kind: "read";
      readonly tests: number;
      readonly failures: number;
      readonly files: readonly ReportedFile[];
    }
  | { readonly kind: "unreadable" };
export type OutputFailure = {
  readonly kind: "unrelayed";
  readonly cause: string;
};
export type BunSummary =
  | { readonly kind: "read"; readonly files: number }
  | { readonly kind: "unreadable" }
  | { readonly kind: "cut short" }
  | OutputFailure;

const isInt = Number.isSafeInteger;
const unreadable = { kind: "unreadable" } as const;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const rootPattern =
  /^(?:<\?xml\b[^>]*\?>\s*)?<testsuites\b([^>]*)>([\s\S]*)<\/testsuites>$/;
const tagPattern =
  /<(\/?)(testsuites|testsuite|testcase|skipped|failure|error|system-out|system-err)\b([^>]*?)(\/?)>/g;
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
function decoded(text: string): string | undefined {
  let ok = true;
  const out = text.replace(
    /&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,
    (whole, hex?: string, dec?: string, name?: string) => {
      if (!hex && !dec) return entities[name?.toLowerCase() ?? ""] ?? whole;
      const code = hex ? parseInt(hex, 16) : Number(dec);
      if (isInt(code) && code <= 0x10_ffff) return String.fromCodePoint(code);
      ok = false;
      return whole;
    },
  );
  return ok ? out : undefined;
}
const count = (a: string, name: string) =>
  Number(new RegExp(`\\s${name}="(\\d+)"`).exec(a)?.[1]);
type OpenFile = {
  file: string;
  tests: number;
  skips: SkippedTest[];
  todos: SkippedTest[];
};
type OpenSuite = { name: string; declared: number; actual: number };
type OpenTest = { name: string; skip: "skip" | "todo" | undefined };
function skippedTest(suites: readonly string[], name: string): SkippedTest {
  const path = [...suites, name];
  const reason = path
    .toReversed()
    .map((t) => /\[skip: ([^\]]*\S[^\]]*)\]$/.exec(t)?.[1])
    .find(Boolean);
  return { title: path.join(" > "), reason };
}
class ReportReader {
  readonly files: OpenFile[] = [];
  suites: OpenSuite[] = [];
  open: OpenTest | undefined;
  detail: string | undefined;
  total = 0;
  ok = true;
  fail() {
    this.ok = false;
  }
  attr(a: string, n: string) {
    const raw = new RegExp(`\\s${n}="([^"]*)"`).exec(a)?.[1];
    if (raw === undefined) return undefined;
    const v = decoded(raw);
    if (v === undefined) this.ok = false;
    return v;
  }
  tag(c: boolean, n: string, a: string, alone: boolean) {
    if (n === "testsuites" || (c && alone)) return this.fail();
    if (this.detail) return this.endDetail(c, n);
    if (c) return this.closeTag(n);
    if (n === "testsuite") return this.openSuite(a, alone);
    if (n === "testcase") return this.test(a, alone);
    this.detailTag(n, a, alone);
  }
  endDetail(c: boolean, n: string) {
    if (c && n === this.detail) this.detail = undefined;
    else this.ok = false;
  }
  closeTag(n: string) {
    if (n === "testsuite") return this.closeSuite();
    if (n === "testcase" && this.open) return this.closeTest();
    this.fail();
  }
  detailTag(n: string, a: string, alone: boolean) {
    const inSuite =
      (n === "system-out" || n === "system-err") && this.suites.length > 0;
    if (!this.open && !inSuite) return this.fail();
    if (n === "skipped" && this.open)
      this.open.skip = this.attr(a, "message") === "TODO" ? "todo" : "skip";
    if (!alone) this.detail = n;
  }
  openSuite(a: string, alone: boolean) {
    const d = count(a, "tests");
    if (alone || this.open || !isInt(d)) return this.fail();
    const name = this.attr(a, "name") ?? "";
    if (!this.suites.length)
      this.files.push({
        file: this.attr(a, "file") ?? name,
        tests: 0,
        skips: [],
        todos: [],
      });
    this.suites.push({ name, declared: d, actual: 0 });
  }
  closeSuite() {
    const s = this.open ? undefined : this.suites.pop();
    const p = this.suites.at(-1);
    if (!s || s.actual !== s.declared) return this.fail();
    if (p) p.actual += s.actual;
    else this.total += s.actual;
  }
  test(a: string, alone: boolean) {
    if (!this.suites.length || this.open) return this.fail();
    this.open = { name: this.attr(a, "name") ?? "", skip: undefined };
    if (alone) this.closeTest();
  }
  ended(n: number) {
    return (
      this.ok &&
      !this.suites.length &&
      !this.open &&
      !this.detail &&
      this.total === n
    );
  }
  closeTest() {
    const f = this.files.at(-1);
    const s = this.suites.at(-1);
    const t = this.open;
    this.open = undefined;
    if (!f || !s || !t) return;
    f.tests += 1;
    s.actual += 1;
    if (!t.skip) return;
    const hit = skippedTest(
      this.suites.slice(1).map((x) => x.name),
      t.name,
    );
    (t.skip === "skip" ? f.skips : f.todos).push(hit);
  }
}

// Platform: Bun JUnit reports open with one <testsuites> root and a <testsuite> per file; no XML parser is shipped.
export function readTestRunReport(text: string): TestRunReport {
  const root = rootPattern.exec(text.trim());
  const tests = count(root?.[1] ?? "", "tests");
  const failures = count(root?.[1] ?? "", "failures");
  if (!Number.isSafeInteger(tests) || !Number.isSafeInteger(failures))
    return { kind: "unreadable" };
  const reader = new ReportReader();
  for (const [, closing, name, attributes, alone] of (root?.[2] ?? "").matchAll(
    tagPattern,
  ))
    reader.tag(closing === "/", name ?? "", attributes ?? "", alone === "/");
  if (!reader.ended(tests) || decoded(root?.[1] ?? "") === undefined)
    return unreadable;
  return { kind: "read", tests, failures, files: reader.files };
}

export const testCountOf = (f: ReportedFile): number =>
  f.tests - f.skips.length - f.todos.length;
export function readTestRunReportAt(path: string): TestRunReport {
  try {
    return readTestRunReport(readFileSync(path, "utf8"));
  } catch {
    return unreadable;
  }
}
export type UnreadableEntry = {
  readonly kind: "unreadable";
  readonly path: string;
  readonly cause: string;
};
export function reportEntryKind(
  path: string,
): string | UnreadableEntry | undefined {
  try {
    const s = lstatSync(path, { throwIfNoEntry: false });
    if (!s) return undefined;
    if (s.isFile()) return "regular file";
    if (s.isSymbolicLink()) return "symbolic link";
    if (s.isDirectory()) return "directory";
    if (s.isFIFO()) return "FIFO";
    if (s.isSocket()) return "socket";
    return "device";
  } catch (e) {
    return { kind: "unreadable", path, cause: messageOf(e) };
  }
}
async function waitWithin(work: Promise<unknown>, ms: number) {
  const s = work.catch(() => {});
  const d = Number.isFinite(ms) ? Math.min(Math.trunc(ms), 2_147_483_647) : 0;
  if (d <= 0) return;
  const b = Promise.withResolvers<void>();
  const t = setTimeout(b.resolve, d);
  await Promise.race([s, b.promise]).finally(() => clearTimeout(t));
}
// Platform: Bun 1.4.5 ends bun test stderr with "Ran N tests across M files." (not a contract).
function bunSummaryReader() {
  const decoder = new TextDecoder();
  let held = "";
  let files: number | undefined;
  const line = (raw: string) => {
    const found = /^Ran \d+ tests? across (\d+) files?\./.exec(
      raw.replace(/\r$/, ""),
    )?.[1];
    if (found) files = Number(found);
  };
  const take = (text: string) => {
    const lines = (held + text).split("\n");
    const tail = lines.pop() ?? "";
    const cut = tail.slice(-65_536);
    const c = cut.charCodeAt(0);
    held =
      tail.length > 65_536 && c >= 0xdc00 && c <= 0xdfff ? cut.slice(1) : cut;
    for (const each of lines) line(each);
  };
  return {
    add: (chunk: Uint8Array) => take(decoder.decode(chunk, { stream: true })),
    summary: (): BunSummary => {
      take(decoder.decode());
      line(held);
      held = "";
      return files !== undefined && isInt(files)
        ? { kind: "read", files }
        : unreadable;
    },
  };
}
export function passBunOutput(
  stream: ReadableStream<Uint8Array>,
  ms: number,
  write = (chunk: Uint8Array) =>
    new Promise<void>((done, fail) =>
      process.stderr.write(chunk, (e) => (e ? fail(e) : done())),
    ),
): () => Promise<BunSummary> {
  const summary = bunSummaryReader();
  const reader = stream.getReader();
  let failure: OutputFailure | undefined;
  let writing = false;
  let done = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const cancel = async () => {
    if (done) return;
    done = true;
    await waitWithin(reader.cancel(), ms);
  };
  const piping = (async () => {
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        summary.add(r.value);
        writing = true;
        await write(r.value);
        writing = false;
        if (done) break;
      }
    } catch (e) {
      failure = { kind: "unrelayed", cause: messageOf(e) };
      await cancel();
    } finally {
      done = true;
      release();
    }
  })();
  return async () => {
    try {
      await waitWithin(piping, ms);
      await cancel();
      const found = failure ?? summary.summary();
      return found.kind === "unreadable" && writing
        ? { kind: "cut short" }
        : found;
    } finally {
      release();
    }
  };
}
export type ReadTestRunReport = Extract<TestRunReport, { kind: "read" }>;
export type ShortFileCount = {
  readonly kind: "short";
  readonly ran: number;
  readonly listed: number;
  readonly named: readonly string[];
};
export type UnreadSummary =
  | { readonly kind: "unsummarised" }
  | Extract<BunSummary, { kind: "cut short" }>
  | OutputFailure;
export type FileCount =
  | { readonly kind: "complete" }
  | { readonly kind: "extra"; readonly ran: number; readonly listed: number }
  | UnreadSummary
  | UnreadableEntry
  | ShortFileCount;
export type GivenRun = {
  readonly args: readonly string[];
  readonly cwd: string;
};
export function countFiles(
  r: ReadTestRunReport,
  s: BunSummary,
  run: GivenRun,
): FileCount {
  if (s.kind === "unreadable") return { kind: "unsummarised" };
  if (s.kind !== "read") return s;
  const listed = new Set(r.files.map((f) => f.file));
  const missing = s.files - listed.size;
  if (missing === 0) return { kind: "complete" };
  if (missing < 0) return { kind: "extra", ran: s.files, listed: listed.size };
  const paths = run.args
    .filter((a) => /^(?:\.{1,2})?\//.test(a))
    .map((a) => resolve(run.cwd, a));
  const kinds = paths.map(reportEntryKind);
  for (const k of kinds) if (typeof k === "object") return k;
  const named = [
    ...new Set(
      paths
        .filter((_, i) => kinds[i] === "regular file")
        .map((p) => relative(run.cwd, p)),
    ),
  ].filter((f) => !listed.has(f));
  return {
    kind: "short",
    ran: s.files,
    listed: listed.size,
    named: named.length === missing ? named : [],
  };
}
export function skippedTestLines(r: ReadTestRunReport): string[] {
  const fmt = (k: string, f: string, t: SkippedTest) =>
    `${k}: ${f}: ${t.title} (reason: ${t.reason ?? "none given"})`;
  return r.files.flatMap(({ file, skips, todos }) => [
    ...skips.map((t) => fmt("Skipped", file, t)),
    ...todos.map((t) => fmt("Todo", file, t)),
  ]);
}
const rerun = "then run the tests again.";
const exited0 = "bun test exited 0";
const repair = ". Repair: ";
const cant = ", so the test run cannot ";
const reportAt = (p: string) => `${exited0} but its JUnit report at ${p}`;
const noTest = "make sure no test or code under test";
const ranLists = (p: string, ran: number, listed: number) =>
  `${exited0} and ran ${ran} test file(s), but its JUnit report at ${p} lists ${listed}`;
export function shortReportRefusal(
  path: string,
  { ran, listed, named }: ShortFileCount,
): string {
  return `${ranLists(path, ran, listed)}, so ${named.length === 0 ? `${ran - listed} test file(s) ran no test, and bun test names none of them${repair}run bun test <file> on each test file to find each one with no test, add a test to it or delete it, ${rerun}` : `these test file(s) ran no test:\n${named.map((f) => `  ${f}`).join("\n")}\nRepair: add a test to each file named above or delete it, then run bun test <file> on it again.`}`;
}
export function missingSummaryRefusal(found: UnreadSummary): string {
  return `${exited0} but ${found.kind === "unrelayed" ? `the test run failed to relay its standard error (${found.cause}), so it read no` : "printed no"} "Ran N tests across M files." summary line${cant}show that every test file it ran holds a test${repair}${found.kind === "unrelayed" ? `keep the test run's standard error open until it ends (do not close the pipe or terminal it writes to), ${rerun}` : `${noTest} calls process.exit or writes over standard error, ${rerun.slice(0, -1)}; if Bun changed its summary line, update bunSummaryReader in test-run-report.ts.`}`;
}
export const reportRefusals = {
  missing: (p: string) =>
    `${exited0} but wrote no JUnit report at ${p}, so either the test run stopped before its end and later tests never ran (a test or the code under test called process.exit), or the run held no test (an empty test file or --shard)${repair}replace each process.exit call the tests reach with process.exitCode, or inject the exit so a test can replace it (run each test file alone with bun test; the one that prints no summary holds the call), or add a test; ${rerun}`,
  unparseable: (p: string) =>
    `${reportAt(p)} is not a complete <testsuites> report with tests and failures counts${cant}show that it reached its end${repair}${noTest} writes to that path or calls process.exit, ${rerun}`,
  special: (p: string, kind: string) =>
    `The JUnit report path ${p} holds a ${kind}, not a regular file, so the test run left it untouched and cannot read a report there${repair}give --reporter-outfile a path that is free or holds a regular file, ${noTest} creates anything at that path, ${rerun}`,
  malformed: () =>
    `--reporter-outfile gives bun test no report path (its value is empty, missing or another option)${cant}check a report${repair}give the path in the same argument, as --reporter-outfile=<path>, ${rerun}`,
  empty: (p: string) =>
    `${reportAt(p)} counts 0 tests, so the test run proved nothing${repair}give the run at least one test, ${rerun}`,
  failed: (p: string, n: number) =>
    `${reportAt(p)} counts ${n} failure(s), so the exit code hid failed tests${repair}find what set the exit code to 0 after a failure (process.exit(0) or process.exitCode = 0 in a test, a hook or the code under test), remove it, ${rerun}`,
  short: shortReportRefusal,
  extra: (p: string, ran: number, listed: number) =>
    `${ranLists(p, ran, listed)}, more than it ran${repair}make sure nothing else writes to that path, ${rerun}`,
  unreadable: ({ path, cause }: UnreadableEntry) =>
    `The test run cannot read ${path} (${cause}), so it cannot check the run${repair}make it and its folders readable, ${rerun}`,
  unsummarised: missingSummaryRefusal,
};
export function outfileOf(args: readonly string[]): string | undefined {
  const re = /^--reporter-outfile(?:=([\s\S]*))?$/;
  const at = args.findLastIndex((a) => re.test(a));
  if (at < 0) return undefined;
  const next = args[at + 1] ?? "";
  return re.exec(args[at] ?? "")?.[1] ?? (next.startsWith("-") ? "" : next);
}
export const hostedCheckTestResultsFolder = ".test-results";
export function hostedCheckReportArgs(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  args: readonly string[] = [],
): string[] {
  if (env.CI !== "true" || outfileOf(args) !== undefined) return [];
  const f = join(cwd, hostedCheckTestResultsFolder);
  mkdirSync(f, { recursive: true });
  return ["--reporter=junit", `--reporter-outfile=${join(f, "junit.xml")}`];
}
const testRunWhy = `${cant}read its testRun setting${repair}`;
export function testTimeoutArgs(args: readonly string[], cwd: string) {
  const none: { args: string[]; refusal?: string } = { args: [] };
  if (args.some((a) => /^--timeout(?:=|$)/.test(a))) return none;
  const path = join(cwd, "package.json");
  if (!existsSync(path)) return none;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return {
      ...none,
      refusal: `package.json could not be read (${messageOf(e)})${testRunWhy}make package.json a readable file, ${rerun}`,
    };
  }
  let section: unknown;
  try {
    section = Reflect.get(Object(JSON.parse(text)), "testRun");
  } catch (e) {
    return {
      ...none,
      refusal: `package.json is not valid JSON (${messageOf(e)})${testRunWhy}fix the JSON syntax in package.json, ${rerun}`,
    };
  }
  if (section === undefined) return none;
  if (
    typeof section === "object" &&
    section !== null &&
    !Array.isArray(section)
  ) {
    const v: unknown = Reflect.get(section, "testTimeoutMilliseconds");
    if (v === undefined) return none;
    if (typeof v === "number" && isInt(v) && v > 0)
      return { args: [`--timeout=${v}`] };
  }
  return {
    ...none,
    refusal: `package.json testRun is ${JSON.stringify(section)}, which gives no testTimeoutMilliseconds that is a whole number of milliseconds above 0${cant}give bun test its per-test timeout${repair}write "testRun": { "testTimeoutMilliseconds": 15000 } with a whole number above 0, or remove it to keep Bun's own default, ${rerun}`,
  };
}
