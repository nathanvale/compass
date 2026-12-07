import { basename, delimiter, dirname } from "node:path";

export const repositoryLocation: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
];

export function withoutRepositoryLocation(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !repositoryLocation.includes(name)),
  );
}

// Platform: a git call that must fail the same way everywhere: no lock
// contention, no lazy fetch, no credential prompt, no replaced objects.
export const gitHardening: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

export function gitEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return { ...withoutRepositoryLocation(env), ...gitHardening };
}

// Platform: `bun run` prepends the caller's node_modules/.bin folders to PATH,
// and a git hook exports the caller's repository location.
function ownTools(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return {
    ...withoutRepositoryLocation(env),
    PATH: (env.PATH ?? "")
      .split(delimiter)
      .filter(
        (entry) =>
          basename(entry) !== ".bin" ||
          basename(dirname(entry)) !== "node_modules",
      )
      .join(delimiter),
  };
}

const defaultGraceMilliseconds = 2_000;
// Platform: The child's group has no live process to signal. ESRCH: every member is
// reaped. EPERM: macOS answers it when every member left is a zombie.
const groupGone = new Set<unknown>(["ESRCH", "EPERM"]);

export type Finished = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly timedOut: boolean;
};

export type Child = {
  readonly pid: number;
  readonly signal: (signal: "SIGTERM" | "SIGINT" | "SIGHUP") => void;
  readonly stop: () => void;
  readonly finished: Promise<Finished>;
};

export function startChild(
  argv: readonly string[],
  {
    cwd,
    env = ownTools(process.env),
    ownGroup = true,
    limitMilliseconds,
    graceMilliseconds = defaultGraceMilliseconds,
  }: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly ownGroup?: boolean;
    readonly limitMilliseconds?: number | undefined;
    readonly graceMilliseconds?: number;
  } = {},
): Child {
  const streams = {
    env: { ...env },
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
  } as const;
  const child = Bun.spawn(
    [...argv],
    cwd === undefined ? streams : { ...streams, cwd },
  );
  const send = (signal: "SIGTERM" | "SIGKILL") => {
    if (!ownGroup) {
      child.kill(signal);
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (!groupGone.has(Reflect.get(Object(error), "code"))) throw error;
    }
  };
  let stopped = false;
  let markStopped = () => {};
  const stopRequested = new Promise<void>((resolve) => {
    markStopped = resolve;
  });
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    markStopped();
    if (graceMilliseconds <= 0) send("SIGKILL");
    else {
      send("SIGTERM");
      escalation = setTimeout(() => send("SIGKILL"), graceMilliseconds);
    }
  };
  let timedOut = false;
  const limit =
    limitMilliseconds === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          stop();
        }, limitMilliseconds);
  const out = collectStream(child.stdout);
  const err = collectStream(child.stderr);
  const finished = (async (): Promise<Finished> => {
    try {
      await Promise.race([
        Promise.all([out.closed, err.closed, child.exited]),
        stopRequested.then(() => child.exited),
      ]);
      if (stopped && ownGroup) send("SIGKILL");
      return {
        stdout: out.text(),
        stderr: err.text(),
        exitCode: await child.exited,
        signalCode: child.signalCode,
        timedOut,
      };
    } finally {
      clearTimeout(limit);
      clearTimeout(escalation);
    }
  })();
  return {
    pid: child.pid,
    signal: (signal) => child.kill(signal),
    stop,
    finished,
  };
}

export async function runWithOwnTools(
  argv: readonly string[],
  cwd: string,
  tracker: { stop?: () => void },
  {
    limitMilliseconds,
    without = [],
  }: {
    readonly limitMilliseconds?: number | undefined;
    readonly without?: readonly string[] | undefined;
  } = {},
) {
  const child = startChild(argv, {
    cwd,
    ...(without.length === 0
      ? {}
      : {
          env: Object.fromEntries(
            Object.entries(ownTools(process.env)).filter(
              ([name]) => !without.includes(name),
            ),
          ),
        }),
    limitMilliseconds,
  });
  tracker.stop = child.stop;
  try {
    const { stdout, stderr, exitCode, signalCode, timedOut } =
      await child.finished;
    return { exitCode, signalCode, timedOut, output: stdout + stderr };
  } finally {
    delete tracker.stop;
  }
}

function collectStream(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  const closed = (async () => {
    for await (const chunk of stream) chunks.push(chunk);
  })().catch(() => {});
  return {
    closed,
    text: () => new TextDecoder().decode(Buffer.concat(chunks)),
  };
}

function ignoreStdinFailure(operation: () => unknown): void {
  try {
    void Promise.resolve(operation()).catch(() => {});
  } catch {
    return;
  }
}

export type ChildSession = {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly write: (chunk: string | Uint8Array) => void;
  readonly endInput: () => void;
  readonly stop: () => void;
  readonly finished: Promise<Finished>;
};

function signalTarget(
  pid: number,
  ownGroup: boolean,
  signal: "SIGTERM" | "SIGKILL",
  fallback: (signal: "SIGTERM" | "SIGKILL") => void,
): void {
  if (!ownGroup) {
    fallback(signal);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!groupGone.has(Reflect.get(Object(error), "code"))) throw error;
  }
}

export type ChildSessionOptions = {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ownGroup?: boolean;
  readonly limitMilliseconds?: number | undefined;
  readonly graceMilliseconds?: number;
};

export function startChildSession(
  argv: readonly string[],
  options: ChildSessionOptions = {},
): ChildSession {
  const cwd = options.cwd;
  const env = options.env ?? ownTools(process.env);
  const ownGroup = options.ownGroup ?? true;
  const limitMilliseconds = options.limitMilliseconds;
  const graceMilliseconds =
    options.graceMilliseconds ?? defaultGraceMilliseconds;
  const child = Bun.spawn([...argv], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
  });
  const kill = (signal: "SIGTERM" | "SIGKILL") =>
    signalTarget(child.pid, ownGroup, signal, (sig) => child.kill(sig));
  const state = {
    stopped: false,
    settled: false,
    timedOut: false,
    escalation: undefined as ReturnType<typeof setTimeout> | undefined,
  };
  let release = () => {};
  const stoppedSignal = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = () => {
    if (state.stopped || state.settled) return;
    state.stopped = true;
    release();
    if (graceMilliseconds <= 0) {
      kill("SIGKILL");
      return;
    }
    kill("SIGTERM");
    state.escalation = setTimeout(() => kill("SIGKILL"), graceMilliseconds);
  };
  const timer =
    limitMilliseconds === undefined
      ? undefined
      : setTimeout(() => {
          state.timedOut = true;
          stop();
        }, limitMilliseconds);
  const err = collectStream(child.stderr);
  const finished = (async (): Promise<Finished> => {
    try {
      const code = await Promise.race([
        Promise.all([err.closed, child.exited]).then(
          ([, exitCode]) => exitCode,
        ),
        stoppedSignal.then(() => child.exited),
      ]);
      if (state.stopped && ownGroup) kill("SIGKILL");
      return {
        stdout: "",
        stderr: err.text(),
        exitCode: code,
        signalCode: child.signalCode,
        timedOut: state.timedOut,
      };
    } finally {
      state.settled = true;
      clearTimeout(timer);
      clearTimeout(state.escalation);
    }
  })();
  return {
    pid: child.pid,
    stdout: child.stdout,
    write: (chunk) => {
      ignoreStdinFailure(() => child.stdin.write(chunk));
      ignoreStdinFailure(() => child.stdin.flush());
    },
    endInput: () => {
      ignoreStdinFailure(() => child.stdin.end());
    },
    stop,
    finished,
  };
}
