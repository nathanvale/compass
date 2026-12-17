import { constants } from "node:os";
import { ownTools } from "./git-environment.ts";

const defaultGraceMilliseconds = 2_000;
const defaultStreamCloseMilliseconds = 500;
const defaultSessionStderrLimitBytes = 10 * 1024 * 1024;
const longestTimerMilliseconds = 2_147_483_647;
// Platform: POSIX keeps a group id while any member lives. ESRCH: every member is
// reaped. EPERM: macOS answers it when every member left is a zombie.
const groupGone = new Set<unknown>(["ESRCH", "EPERM"]);
const liveGroups = new Map<number, Promise<unknown>>();
const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 0;
const clampTimer = (ms: number) =>
  Number.isFinite(ms) && ms > 0
    ? Math.min(Math.trunc(ms), longestTimerMilliseconds)
    : 0;
function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL" | 0): boolean {
  if (!validPid(pid)) return true;
  try {
    return !process.kill(-pid, signal);
  } catch (error) {
    if (groupGone.has(Reflect.get(Object(error), "code"))) return true;
    throw error;
  }
}
function holdGroup(pid: number, finished: Promise<unknown>): void {
  if (!validPid(pid)) return;
  liveGroups.set(pid, finished);
  const release = () => {
    if (liveGroups.get(pid) === finished && signalGroup(pid, 0))
      liveGroups.delete(pid);
  };
  finished.then(release, release).catch(() => {});
}
export async function stopLiveGroups(
  graceMilliseconds: number = defaultGraceMilliseconds,
): Promise<void> {
  for (const [pid] of liveGroups)
    if (signalGroup(pid, 0)) liveGroups.delete(pid);
  const held = [...liveGroups];
  for (const [pid] of held) signalGroup(pid, "SIGTERM");
  if (graceMilliseconds > 0)
    await waitWithinBound(
      Promise.allSettled(held.map(([, finished]) => finished)),
      graceMilliseconds,
    );
  for (const [pid] of liveGroups) signalGroup(pid, "SIGKILL");
}
export type StreamName = "stdout" | "stderr";
export type Finished =
  | {
      readonly kind: "exited";
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number;
      readonly signalCode: NodeJS.Signals | number | null;
      readonly timedOut: boolean;
      readonly incompleteStreams?: true;
    }
  | {
      readonly kind: "stream-error";
      readonly stream: StreamName;
      readonly error: unknown;
      readonly stdout: string;
      readonly stderr: string;
    };
export type Child = {
  readonly pid: number;
  readonly signal: (signal: "SIGTERM" | "SIGINT" | "SIGHUP") => void;
  readonly stop: () => void;
  readonly finished: Promise<Finished>;
};
export function streamErrorMessage(
  f: Extract<Finished, { readonly kind: "stream-error" }>,
): string {
  const d = f.error instanceof Error ? f.error.message : String(f.error);
  return `failed while reading ${f.stream}: ${d}. Repair: rerun; if it repeats, check what holds or closes the child's pipes.`;
}
export type ChildProcess = {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly kill: (signal?: NodeJS.Signals | number) => void;
};
export type SpawnChild = (
  argv: readonly string[],
  options: {
    readonly cwd?: string | undefined;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly stdout: "pipe";
    readonly stderr: "pipe";
    readonly detached: boolean;
    readonly stdin?: ChildInput;
  },
) => ChildProcess;
export type ChildInput = Uint8Array | ReadableStream<Uint8Array>;
export type ChildOptions = {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ownGroup?: boolean;
  readonly limitMilliseconds?: number | undefined;
  readonly graceMilliseconds?: number;
  readonly streamCloseMilliseconds?: number;
};
export type StartChildOptions = ChildOptions & {
  readonly spawn?: SpawnChild | undefined;
  readonly input?: ChildInput | undefined;
  readonly outputLimitBytes?: number | undefined;
  readonly onOutput?:
    | ((stream: StreamName, chunk: Uint8Array) => void)
    | undefined;
};
export function startChild(
  argv: readonly string[],
  options: StartChildOptions = {},
): Child {
  const { cwd, env = ownTools(process.env), ownGroup = true } = options;
  const { spawn, input, outputLimitBytes, onOutput } = options;
  refuseLimit("startChild", "outputLimitBytes", outputLimitBytes);
  const child: ChildProcess = (spawn ?? Bun.spawn)([...argv], {
    ...(cwd === undefined ? {} : { cwd }),
    ...(input === undefined ? {} : { stdin: input }),
    env: { ...env },
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
  });
  const ladder = stopLadder(child, options);
  const watch = { limitBytes: outputLimitBytes, onOutput, onStop: ladder.stop };
  const out = collectStream(child.stdout, "stdout", watch);
  const err = collectStream(child.stderr, "stderr", watch);
  const finished = settle(child, [out, err], ladder);
  if (ownGroup) holdGroup(child.pid, finished);
  const signal: Child["signal"] = (s) => child.kill(s);
  return { pid: child.pid, signal, stop: ladder.stop, finished };
}
export async function runWithOwnTools(
  argv: readonly string[],
  cwd: string,
  tracker: { stop?: () => void },
  options: {
    readonly limitMilliseconds?: number | undefined;
    readonly without?: readonly string[] | undefined;
    readonly overrides?: Readonly<Record<string, string>> | undefined;
  } = {},
) {
  const { limitMilliseconds, without = [], overrides = {} } = options;
  const env = Object.fromEntries(
    Object.entries(ownTools(process.env)).filter(([k]) => !without.includes(k)),
  );
  const child = startChild(argv, {
    cwd,
    env: { ...env, ...overrides },
    limitMilliseconds,
  });
  tracker.stop = child.stop;
  try {
    const { stdout, stderr, ...outcome } = await child.finished;
    return { ...outcome, output: stdout + stderr };
  } finally {
    delete tracker.stop;
  }
}
type StreamStatus =
  | { readonly kind: "open" }
  | { readonly kind: "closed" }
  | { readonly kind: "error"; readonly error: unknown };
type CollectedStream = {
  readonly closed: Promise<void>;
  readonly cancel: () => void;
  readonly status: () => StreamStatus;
  readonly text: () => string;
};
type OutputWatch = {
  readonly limitBytes?: number | undefined;
  readonly onOutput?: StartChildOptions["onOutput"];
  readonly onStop?: () => void;
};
function collectStream(
  stream: ReadableStream<Uint8Array>,
  name: StreamName = "stderr",
  { limitBytes = Infinity, onOutput, onStop }: OutputWatch = {},
): CollectedStream {
  const chunks: Uint8Array[] = [];
  let status: StreamStatus = { kind: "open" };
  let cancelled = false;
  let reading = true;
  let bytes = 0;
  const watching = new Set<Promise<unknown>>();
  const reader = stream.getReader();
  const fail = (error: unknown) => {
    if (status.kind !== "open") return;
    status = { kind: "error", error };
    onStop?.();
  };
  const take = (chunk: Uint8Array) => {
    bytes += chunk.byteLength;
    if (bytes > limitBytes) fail(overLimit(limitBytes));
    if (status.kind !== "open") return;
    chunks.push(chunk);
    if (onOutput === undefined) return;
    const held: Promise<unknown> = Promise.try(() => onOutput(name, chunk))
      .catch(fail)
      .finally(() => watching.delete(held));
    watching.add(held);
  };
  const closed = (async (): Promise<void> => {
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read())
        take(r.value);
      await Promise.all(watching);
      if (status.kind === "open") status = { kind: "closed" };
    } catch (error) {
      if (status.kind === "open") {
        if (cancelled) status = { kind: "closed" };
        else fail(error);
      }
    } finally {
      reading = false;
      reader.releaseLock();
    }
  })();
  return {
    closed,
    cancel: () => {
      if (!reading || cancelled) return;
      cancelled = true;
      void reader.cancel().catch(() => {});
    },
    status: () => status,
    text: () => new TextDecoder().decode(Buffer.concat(chunks)),
  };
}
async function waitWithinBound(
  work: Promise<unknown>,
  boundMilliseconds: number,
): Promise<boolean> {
  const delay = clampTimer(boundMilliseconds);
  if (delay <= 0) return false;
  const bound = Promise.withResolvers<boolean>();
  const timer = setTimeout(bound.resolve, delay, false);
  return await Promise.race([work.then(() => true), bound.promise]).finally(
    () => clearTimeout(timer),
  );
}
function finishFromStreams(
  out: CollectedStream | undefined,
  err: CollectedStream,
  exitCode: number,
  signalCode: NodeJS.Signals | number | null,
  timedOut: boolean,
  incompleteStreams: boolean,
): Finished {
  const stdout = out?.text() ?? "";
  const stderr = err.text();
  for (const [stream, status] of [
    ["stdout", out?.status()],
    ["stderr", err.status()],
  ] as const)
    if (status?.kind === "error") {
      const { error } = status;
      return { kind: "stream-error", stream, error, stdout, stderr };
    }
  return {
    kind: "exited",
    stdout,
    stderr,
    exitCode,
    signalCode,
    timedOut,
    ...(incompleteStreams ? { incompleteStreams: true } : {}),
  };
}
const signalNumber = (signal: NodeJS.Signals | number | null): number =>
  (typeof signal === "string" ? constants.signals[signal] : signal) ?? 0;
const utf8Width = (b: number) =>
  b < 0x80 ? 1 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4;
function decodeWithinBytes(bytes: Uint8Array, limit: number): string {
  let end = Math.min(bytes.length, limit);
  if (end < bytes.length && end > 0) {
    let start = end - 1;
    while (start > 0 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start -= 1;
    if (start + utf8Width(bytes[start] ?? 0) > end) end = start;
  }
  return new TextDecoder().decode(bytes.subarray(0, end));
}
function refuseLimit(form: string, name: string, value?: number, least = 0) {
  if (value === undefined || (Number.isSafeInteger(value) && value >= least))
    return;
  throw new RangeError(
    `${form} was given ${name} ${value}. Repair: pass a whole number, ${least} or more.`,
  );
}
const overLimit = (limitBytes: number) =>
  new Error(
    `it passed the ${limitBytes}-byte output limit, so the child was stopped. Repair: make the child write less, or raise outputLimitBytes`,
  );
export type ChildWaitOptions = Pick<
  ChildOptions,
  "cwd" | "env" | "ownGroup"
> & {
  readonly input?: Uint8Array | undefined;
  readonly limitMilliseconds: number;
  readonly outputLimitBytes: number;
};
export function runChildAndWait(
  argv: readonly string[],
  options: ChildWaitOptions,
): Finished {
  const { cwd, env = ownTools(process.env), ownGroup = true } = options;
  const { input, limitMilliseconds, outputLimitBytes } = options;
  refuseLimit("runChildAndWait", "limitMilliseconds", limitMilliseconds, 1);
  refuseLimit("runChildAndWait", "outputLimitBytes", outputLimitBytes);
  const run = Bun.spawnSync([...argv], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...env },
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
    timeout: clampTimer(limitMilliseconds),
    killSignal: "SIGKILL",
    maxBuffer: Math.max(outputLimitBytes, 1),
  });
  if (ownGroup) signalGroup(run.pid, "SIGKILL");
  const stdout = decodeWithinBytes(run.stdout, outputLimitBytes);
  const stderr = decodeWithinBytes(run.stderr, outputLimitBytes);
  const error = overLimit(outputLimitBytes);
  if (run.stdout.length > outputLimitBytes)
    return { kind: "stream-error", stream: "stdout", error, stdout, stderr };
  if (run.stderr.length > outputLimitBytes)
    return { kind: "stream-error", stream: "stderr", error, stdout, stderr };
  const signalCode = run.signalCode ?? null;
  const exitCode =
    signalCode !== null ? 128 + signalNumber(signalCode) : (run.exitCode ?? 0);
  const timedOut = run.exitedDueToTimeout === true;
  return { kind: "exited", stdout, stderr, exitCode, signalCode, timedOut };
}
export type ChildSession = {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly write: (chunk: string | Uint8Array) => void;
  readonly endInput: () => void;
  readonly stop: () => void;
  readonly finished: Promise<Finished>;
};
type StopLadder = {
  readonly state: { stopped: boolean; settled: boolean; timedOut: boolean };
  readonly stop: () => void;
  readonly send: (signal: "SIGTERM" | "SIGKILL") => void;
  readonly ownGroup: boolean;
  readonly streamCloseMilliseconds: number;
  readonly requested: Promise<void>;
  readonly clearLimit: () => void;
  readonly clear: () => void;
};
function stopLadder(
  child: Pick<ChildProcess, "pid" | "kill">,
  options: ChildOptions,
): StopLadder {
  const { ownGroup = true, limitMilliseconds } = options;
  const {
    graceMilliseconds = defaultGraceMilliseconds,
    streamCloseMilliseconds = defaultStreamCloseMilliseconds,
  } = options;
  const send = (signal: "SIGTERM" | "SIGKILL") => {
    if (ownGroup) signalGroup(child.pid, signal);
    else child.kill(signal);
  };
  const state = { stopped: false, settled: false, timedOut: false };
  const requested = Promise.withResolvers<void>();
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (state.stopped || state.settled) return;
    state.stopped = true;
    clearTimeout(limit);
    requested.resolve();
    const grace = clampTimer(graceMilliseconds);
    if (grace <= 0) return send("SIGKILL");
    send("SIGTERM");
    escalation = setTimeout(() => send("SIGKILL"), grace);
  };
  const limit =
    limitMilliseconds === undefined
      ? undefined
      : setTimeout(() => {
          state.timedOut = true;
          stop();
        }, clampTimer(limitMilliseconds));
  const clearLimit = () => {
    clearTimeout(limit);
    clearTimeout(escalation);
  };
  return {
    state,
    stop,
    send,
    ownGroup,
    streamCloseMilliseconds,
    requested: requested.promise,
    clearLimit,
    clear: () => {
      clearLimit();
      requested.resolve();
    },
  };
}
async function settle(
  child: Pick<ChildProcess, "exited" | "signalCode">,
  [out, err]: readonly [CollectedStream | undefined, CollectedStream],
  ladder: StopLadder,
): Promise<Finished> {
  const streams = out === undefined ? [err] : [out, err];
  const closed = Promise.all(streams.map((stream) => stream.closed));
  let incompleteStreams = false;
  try {
    await Promise.race([
      Promise.all([closed, child.exited]),
      ladder.requested.then(() => child.exited),
    ]);
    ladder.clearLimit();
    if (ladder.state.stopped && ladder.ownGroup) ladder.send("SIGKILL");
    if (
      ladder.state.stopped &&
      !(await waitWithinBound(closed, ladder.streamCloseMilliseconds))
    ) {
      incompleteStreams = true;
      for (const stream of streams) stream.cancel();
    }
    const code = await child.exited;
    return finishFromStreams(
      out,
      err,
      code,
      child.signalCode,
      ladder.state.timedOut,
      incompleteStreams,
    );
  } finally {
    ladder.state.settled = true;
    for (const stream of streams) stream.cancel();
    ladder.clear();
  }
}
export type ChildSessionOptions = ChildOptions & {
  readonly outputLimitBytes?: number | undefined;
};
export function startChildSession(
  argv: readonly string[],
  options: ChildSessionOptions = {},
): ChildSession {
  const { cwd, env = ownTools(process.env), ownGroup = true } = options;
  const { outputLimitBytes } = options;
  refuseLimit("startChildSession", "outputLimitBytes", outputLimitBytes);
  const child = Bun.spawn([...argv], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
  });
  const ladder = stopLadder(child, options);
  const err = collectStream(child.stderr, "stderr", {
    limitBytes: outputLimitBytes ?? defaultSessionStderrLimitBytes,
    onStop: ladder.stop,
  });
  const finished = settle(child, [undefined, err], ladder);
  if (ownGroup) holdGroup(child.pid, finished);
  let stdinQueue: Promise<unknown> = Promise.resolve();
  const enqueue = (op: () => unknown) => {
    stdinQueue = stdinQueue.then(op).catch(() => {});
  };
  return {
    pid: child.pid,
    stdout: child.stdout,
    write: (chunk) => {
      enqueue(() => child.stdin.write(chunk));
      enqueue(() => child.stdin.flush());
    },
    endInput: () => enqueue(() => child.stdin.end()),
    stop: ladder.stop,
    finished,
  };
}
