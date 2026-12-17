export type Env = Readonly<Record<string, string | undefined>>;

const repositoryLocation = new Set(
  "GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX GIT_SUPER_PREFIX GIT_QUARANTINE_PATH".split(
    " ",
  ),
);

export function withoutRepositoryLocation(
  env: Env,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !repositoryLocation.has(name)),
  );
}

type ProcessResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
};

type Milliseconds = number & { readonly __brand: "Milliseconds" };
const maxMilliseconds = 2_147_483_647;

function isMilliseconds(value: number): value is Milliseconds {
  return Number.isSafeInteger(value) && value > 0 && value <= maxMilliseconds;
}

function milliseconds(value: number): Milliseconds {
  if (!isMilliseconds(value))
    throw new RangeError(
      `Expected positive integer milliseconds up to ${maxMilliseconds}, got ${value}`,
    );
  return value;
}

// Platform: Fallow audit measured 2026-12-06 on Linux aarch64 14-core container: template cold max 1240 ms (5 runs), generated cold max 218 ms (5 runs); ~48x margin for slow hosted runners and larger repos.
const fallowTimeoutMilliseconds = milliseconds(60_000);
const fallowGraceMilliseconds = milliseconds(2_000);
const fallowTimeoutEnv = "FALLOW_GATE_TIMEOUT_MS";
const defaultMaxOutputBytes = 16 * 1024 * 1024;

type TerminationSignal = "SIGHUP" | "SIGINT" | "SIGTERM";
const terminationSignals: readonly TerminationSignal[] = [
  "SIGHUP",
  "SIGINT",
  "SIGTERM",
];
const signalExitCodes = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
} as const satisfies Record<TerminationSignal, number>;

type StopReason =
  | { readonly kind: "none" }
  | { readonly kind: "timeout" }
  | { readonly kind: "signal"; readonly signal: TerminationSignal };

type FallowProcessOptions = {
  readonly maxOutputBytes?: number;
  readonly killProcess?: (
    pid: number,
    signal: "SIGTERM" | "SIGKILL" | 0,
  ) => void;
};

function parseFallowLimit(
  env: Env,
  makeFailure: (reason: string, repair: string) => Error,
): Milliseconds {
  const raw = env[fallowTimeoutEnv];
  if (raw === undefined || raw === "") return fallowTimeoutMilliseconds;
  const parsed = Number(raw);
  if (!isMilliseconds(parsed))
    throw makeFailure(
      `${fallowTimeoutEnv} must be a positive integer in milliseconds up to ${maxMilliseconds}, got "${raw}".`,
      `set ${fallowTimeoutEnv} to a positive integer up to ${maxMilliseconds} or unset it, then run the check again.`,
    );
  return parsed;
}

function errorCodeOf(error: unknown): unknown {
  return Reflect.get(Object(error), "code");
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProcessAlive(
  pid: number,
  killProcess: (pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => void,
): boolean {
  try {
    killProcess(pid, 0);
    return true;
  } catch (error) {
    return errorCodeOf(error) !== "ESRCH";
  }
}

function signalProcessGroup(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
  killProcess: (pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => void,
  leaderExited: () => boolean,
): string | undefined {
  try {
    killProcess(-pid, signal);
    return undefined;
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ESRCH") return undefined;
    if (
      code === "EPERM" &&
      (leaderExited() || !isProcessAlive(pid, killProcess))
    )
      return undefined;
    return `could not send ${signal} to fallow audit process group ${pid}: ${errorMessageOf(error)}.`;
  }
}

type CollectedOutput = {
  readonly closed: Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly isTruncated: () => boolean;
  readonly readError: () => unknown;
  readonly text: () => string;
};

function collectOutput(
  stream: ReadableStream<Uint8Array>,
  maxOutputBytes: number,
): CollectedOutput {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  let cancelled = false;
  let streamError: unknown;
  const reader = stream.getReader();
  const closed = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const room = maxOutputBytes - kept;
        if (value.byteLength > room) truncated = true;
        if (room > 0) {
          const part =
            value.byteLength <= room ? value : value.subarray(0, room);
          chunks.push(part);
          kept += part.byteLength;
        }
      }
    } catch (error) {
      if (!cancelled) streamError = error;
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    closed,
    cancel: async () => {
      cancelled = true;
      try {
        await reader.cancel();
      } catch {
        return;
      }
      await closed;
    },
    isTruncated: () => truncated,
    readError: () => streamError,
    text: () => new TextDecoder().decode(Buffer.concat(chunks)),
  };
}

async function handleStopReason(input: {
  readonly reason: Exclude<StopReason, { readonly kind: "none" }>;
  readonly limitMs: Milliseconds;
  readonly signalKill: () => void;
  readonly getKillFailure: () => string | undefined;
  readonly out: CollectedOutput;
  readonly err: CollectedOutput;
  readonly makeFailure: (reason: string, repair: string) => Error;
}): Promise<ProcessResult> {
  if (input.getKillFailure() === undefined) input.signalKill();
  await Promise.all([input.out.cancel(), input.err.cancel()]);
  const killFailure = input.getKillFailure();
  if (killFailure !== undefined)
    throw input.makeFailure(
      killFailure,
      "stop the lingering fallow audit process by hand, then run the check again.",
    );
  if (input.reason.kind === "timeout")
    throw input.makeFailure(
      `fallow audit did not finish within ${input.limitMs} ms.`,
      "run fallow audit by hand to see where it waits, then run the check again.",
    );
  return {
    stdout: "",
    stderr: "",
    code: signalExitCodes[input.reason.signal],
  };
}

function finalizeFallowOutput(input: {
  readonly exitCode: number;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly out: CollectedOutput;
  readonly err: CollectedOutput;
  readonly maxOutputBytes: number;
  readonly makeFailure: (reason: string, repair: string) => Error;
}): ProcessResult {
  const { exitCode, signalCode, out, err, maxOutputBytes, makeFailure } = input;
  if (signalCode !== null)
    throw makeFailure(
      `fallow audit stopped on signal ${signalCode}.`,
      "run fallow audit by hand, then run the check again.",
    );
  const streamErrors = [
    ["standard output", out.readError()],
    ["standard error", err.readError()],
  ] as const;
  for (const [label, error] of streamErrors)
    if (error !== undefined)
      throw makeFailure(
        `could not read fallow audit ${label}: ${errorMessageOf(error)}.`,
        "run fallow audit by hand, then run the check again.",
      );
  const truncatedStream = out.isTruncated()
    ? "standard output"
    : err.isTruncated()
      ? "standard error"
      : undefined;
  if (truncatedStream !== undefined)
    throw makeFailure(
      `fallow audit ${truncatedStream} passed ${maxOutputBytes} bytes and was cut.`,
      "run fallow audit by hand for the whole report, then run the check again.",
    );
  return { stdout: out.text(), stderr: err.text(), code: exitCode };
}

export async function runFallowProcess(
  fallow: string,
  tree: string,
  args: readonly string[],
  env: Env,
  makeFailure: (reason: string, repair: string) => Error,
  options: FallowProcessOptions = {},
): Promise<ProcessResult> {
  const limitMs = parseFallowLimit(env, makeFailure);
  const maxOutputBytes = options.maxOutputBytes ?? defaultMaxOutputBytes;
  const killProcess =
    options.killProcess ??
    ((pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => {
      process.kill(pid, signal);
    });
  const graceMs = Math.min(fallowGraceMilliseconds, limitMs);
  const stopState: { current: StopReason } = { current: { kind: "none" } };
  let groupLeader: number | undefined;
  let leaderExited = () => false;
  let killFailure: string | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  let markStopped = () => {};
  const stopRequested = new Promise<void>((resolveStop) => {
    markStopped = resolveStop;
  });
  let markKillFailed = () => {};
  const killFailed = new Promise<void>((resolveKillFailed) => {
    markKillFailed = resolveKillFailed;
  });
  function signalFallow(signal: "SIGTERM" | "SIGKILL"): void {
    if (groupLeader === undefined) return;
    const failureMessage = signalProcessGroup(
      groupLeader,
      signal,
      killProcess,
      leaderExited,
    );
    if (failureMessage !== undefined && killFailure === undefined) {
      killFailure = failureMessage;
      markKillFailed();
    }
  }
  function stopChildGroup(
    reason: Exclude<StopReason, { readonly kind: "none" }>,
  ): void {
    if (stopState.current.kind !== "none") return;
    stopState.current = reason;
    markStopped();
    signalFallow("SIGTERM");
    escalation = setTimeout(() => signalFallow("SIGKILL"), graceMs);
  }
  const signalListeners = terminationSignals.map((signal) => {
    const listener = (): void => stopChildGroup({ kind: "signal", signal });
    process.on(signal, listener);
    return [signal, listener] as const;
  });
  try {
    const child = Bun.spawn([fallow, "audit", ...args], {
      cwd: tree,
      env: { ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    groupLeader = child.pid;
    leaderExited = () => child.exitCode !== null || child.signalCode !== null;
    limitTimer = setTimeout(() => stopChildGroup({ kind: "timeout" }), limitMs);
    const out = collectOutput(child.stdout, maxOutputBytes);
    const err = collectOutput(child.stderr, maxOutputBytes);
    await Promise.race([
      Promise.all([out.closed, err.closed, child.exited]),
      stopRequested.then(() => Promise.race([child.exited, killFailed])),
    ]);
    const reason = stopState.current;
    if (reason.kind !== "none")
      return await handleStopReason({
        reason,
        limitMs,
        signalKill: () => signalFallow("SIGKILL"),
        getKillFailure: () => killFailure,
        out,
        err,
        makeFailure,
      });
    const exitCode = await child.exited;
    return finalizeFallowOutput({
      exitCode,
      signalCode: child.signalCode,
      out,
      err,
      maxOutputBytes,
      makeFailure,
    });
  } finally {
    clearTimeout(limitTimer);
    clearTimeout(escalation);
    for (const [signal, listener] of signalListeners)
      process.off(signal, listener);
  }
}
