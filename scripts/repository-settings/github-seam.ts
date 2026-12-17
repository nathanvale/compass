import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export type SeamAction = "GET" | "PATCH" | "POST" | "PUT" | "DELETE";

export type SeamResult = {
  readonly status: number;
  readonly body: unknown;
  readonly message?: string;
};

export type SettingsSeam = {
  readonly request: (
    method: SeamAction,
    endpoint: string,
    payload?: unknown,
  ) => Promise<SeamResult>;
};

export type RepositoryTarget = {
  readonly repositoryOwner: string;
  readonly name: string;
};

const ghTimeoutMilliseconds = 15_000;
const ghKillGraceMilliseconds = 500;
const ghMaxOutputBytes = 4 * 1024 * 1024;
const gitTimeoutMilliseconds = 4_000;
const gitMaxBufferBytes = 64 * 1024;
const maxRepositoryJsonBytes = 64 * 1024;
const readChunkBytes = 65_536;

const gitLocationVariables: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
  "GIT_QUARANTINE_PATH",
];

function isStrippedGitVariable(name: string): boolean {
  return (
    gitLocationVariables.includes(name) ||
    name === "GIT_SHALLOW_FILE" ||
    name === "GIT_CONFIG" ||
    name.startsWith("GIT_CONFIG_")
  );
}

function gitEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([name]) => !isStrippedGitVariable(name)),
  );
  return {
    ...cleaned,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
}

export function readBoundedFileText(
  file: string,
  maxBytes: number,
  label: string,
): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      Reflect.get(error, "code") === "ENOENT"
    )
      return undefined;
    throw error;
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(Math.min(maxBytes + 1, readChunkBytes));
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes)
        throw new Error(
          `${label} exceeds the ${String(maxBytes)}-byte limit. Repair: reduce ${label} to ${String(maxBytes)} bytes or fewer.`,
        );
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function runGitOriginUrl(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): RepositoryTarget | undefined {
  const remote = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: gitEnvironment(env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: gitTimeoutMilliseconds,
    killSignal: "SIGKILL",
    maxBuffer: gitMaxBufferBytes,
  });
  if (
    remote.exitedDueToTimeout ||
    (remote.signalCode !== null && remote.signalCode !== undefined) ||
    remote.exitCode !== 0
  )
    return undefined;
  return parseRemoteTarget(remote.stdout.toString());
}

export function originRepositoryTarget(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RepositoryTarget | undefined {
  return runGitOriginUrl(root, ["remote", "get-url", "--push", "origin"], env);
}

function parseRemoteTarget(url: string): RepositoryTarget | undefined {
  const trimmed = url.trim().replace(/\.git$/, "");
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)$/i.exec(
    trimmed,
  );
  if (httpsMatch?.[1] !== undefined && httpsMatch[2] !== undefined)
    return { repositoryOwner: httpsMatch[1], name: httpsMatch[2] };
  const sshMatch =
    /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+)$/i.exec(trimmed);
  if (sshMatch?.[1] !== undefined && sshMatch[2] !== undefined)
    return { repositoryOwner: sshMatch[1], name: sshMatch[2] };
  return undefined;
}

function parseRepositorySlug(value: string): RepositoryTarget | undefined {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim());
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { repositoryOwner: match[1], name: match[2] };
}

export function resolveRepositoryTarget(
  root: string,
  explicitRepo?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RepositoryTarget | undefined {
  if (explicitRepo !== undefined) return parseRepositorySlug(explicitRepo);
  const pushTarget = originRepositoryTarget(root, env);
  if (pushTarget !== undefined) return pushTarget;
  const fetchTarget = runGitOriginUrl(
    root,
    ["remote", "get-url", "origin"],
    env,
  );
  if (fetchTarget !== undefined) return fetchTarget;
  const text = readBoundedFileText(
    join(root, "repository.json"),
    maxRepositoryJsonBytes,
    "repository.json",
  );
  if (text === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `repository.json is not valid JSON (${detail}). Repair: fix repository.json or pass --repo owner/name.`,
      { cause: error },
    );
  }
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new Error(
      "repository.json must be a JSON object. Repair: fix repository.json or pass --repo owner/name.",
    );
  const web: unknown = Reflect.get(data, "web");
  if (web === undefined) return undefined;
  if (typeof web !== "string")
    throw new Error(
      "repository.json web field must be a string. Repair: fix repository.json or pass --repo owner/name.",
    );
  return parseRemoteTarget(web);
}

function parseJsonBody(
  text: string,
):
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly raw: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, body: null };
  try {
    return { ok: true, body: JSON.parse(trimmed) };
  } catch {
    return { ok: false, raw: trimmed };
  }
}

function extractHttpStatus(stderr: string, body: unknown): number {
  const bodyStatus: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "status")
      : undefined;
  if (typeof bodyStatus === "string" && /^\d{3}$/.test(bodyStatus))
    return Number(bodyStatus);
  if (typeof bodyStatus === "number") return bodyStatus;
  const match = /HTTP (\d{3})/.exec(stderr);
  return match?.[1] !== undefined ? Number(match[1]) : 0;
}

function extractMessage(stderr: string, body: unknown): string {
  const bodyMessage: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "message")
      : undefined;
  if (typeof bodyMessage === "string" && bodyMessage.trim() !== "")
    return bodyMessage.trim();
  return stderr.trim();
}

function commandSeamArguments(
  method: SeamAction,
  endpoint: string,
  hasPayload: boolean,
  executable = "gh",
): readonly string[] {
  const args = [
    executable,
    "api",
    "--hostname",
    "github.com",
    "--method",
    method,
    "-H",
    "Accept: application/vnd.github+json",
    "-H",
    "X-GitHub-Api-Version: 2022-11-28",
    endpoint,
  ];
  if (hasPayload) args.push("--input", "-");
  return args;
}

function startErrorMessage(
  method: SeamAction,
  endpoint: string,
  error: unknown,
): string {
  const detail = error instanceof Error ? error.message : String(error);
  const code: unknown =
    typeof error === "object" && error !== null
      ? Reflect.get(error, "code")
      : undefined;
  return code === "ENOENT"
    ? `gh executable not found on PATH (${detail})`
    : `gh api ${method} ${endpoint} failed to start: ${detail}`;
}

function startCappedReader(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onOverflow: () => void,
): {
  readonly done: Promise<{ readonly text: string; readonly exceeded: boolean }>;
  readonly cancel: () => void;
} {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  const done = (async () => {
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished || cancelled) break;
        if (total + value.byteLength > maxBytes) {
          onOverflow();
          cancel();
          return {
            text: Buffer.concat(chunks, total).toString("utf8"),
            exceeded: true,
          };
        }
        chunks.push(value);
        total += value.byteLength;
      }
      return {
        text: Buffer.concat(chunks, total).toString("utf8"),
        exceeded: false,
      };
    } catch {
      return {
        text: Buffer.concat(chunks, total).toString("utf8"),
        exceeded: false,
      };
    } finally {
      reader.releaseLock();
    }
  })();
  return { done, cancel };
}

function killQuietly(
  child: Bun.Subprocess<"ignore" | Uint8Array, "pipe", "pipe">,
  signal: "SIGTERM" | "SIGKILL",
): void {
  try {
    child.kill(signal);
  } catch {
    return;
  }
}

function interpretCommandOutput(
  method: SeamAction,
  endpoint: string,
  exitCode: number | null,
  stdout: string,
  stderr: string,
): SeamResult {
  const parsed = parseJsonBody(stdout);
  if (exitCode === 0) {
    if (!parsed.ok)
      return {
        status: 0,
        body: null,
        message: `gh api ${method} ${endpoint} returned invalid JSON`,
      };
    return { status: 200, body: parsed.body };
  }
  const body = parsed.ok ? parsed.body : parsed.raw;
  return {
    status: extractHttpStatus(stderr, body),
    body,
    message: extractMessage(stderr, body),
  };
}

function abortReason(
  method: SeamAction,
  endpoint: string,
  state: {
    readonly timedOut: boolean;
    readonly overflowed: boolean;
    readonly signalCode: string | number | null | undefined;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
  },
): string | undefined {
  if (state.timedOut)
    return `gh api ${method} ${endpoint} timed out after ${String(state.timeoutMs)} ms`;
  if (state.overflowed)
    return `gh api ${method} ${endpoint} output exceeded ${String(state.maxOutputBytes)} bytes`;
  if (state.signalCode !== null && state.signalCode !== undefined)
    return `gh api ${method} ${endpoint} terminated by signal ${String(state.signalCode)}`;
  return undefined;
}

export function commandSeam(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  executable = "gh",
  limits?: {
    readonly timeoutMs?: number;
    readonly killGraceMs?: number;
    readonly maxOutputBytes?: number;
  },
): SettingsSeam {
  const timeoutMs = limits?.timeoutMs ?? ghTimeoutMilliseconds;
  const killGraceMs = limits?.killGraceMs ?? ghKillGraceMilliseconds;
  const maxOutputBytes = limits?.maxOutputBytes ?? ghMaxOutputBytes;

  return {
    request: async (method, endpoint, payload) => {
      const args = [
        ...commandSeamArguments(
          method,
          endpoint,
          payload !== undefined,
          executable,
        ),
      ];
      let child: Bun.Subprocess<"ignore" | Uint8Array, "pipe", "pipe">;
      try {
        child = Bun.spawn(args, {
          cwd,
          env: { ...env },
          stdin:
            payload === undefined
              ? "ignore"
              : new TextEncoder().encode(JSON.stringify(payload)),
          stdout: "pipe",
          stderr: "pipe",
        });
      } catch (error) {
        return {
          status: 0,
          body: null,
          message: startErrorMessage(method, endpoint, error),
        };
      }

      let timedOut = false;
      let overflowed = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const triggerOverflow = () => {
        overflowed = true;
        killQuietly(child, "SIGKILL");
      };
      const stdoutReader = startCappedReader(
        child.stdout,
        maxOutputBytes,
        triggerOverflow,
      );
      const stderrReader = startCappedReader(
        child.stderr,
        maxOutputBytes,
        triggerOverflow,
      );
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        killQuietly(child, "SIGTERM");
        graceTimer = setTimeout(() => {
          killQuietly(child, "SIGKILL");
          stdoutReader.cancel();
          stderrReader.cancel();
        }, killGraceMs);
      }, timeoutMs);

      let stdoutRead: { readonly text: string; readonly exceeded: boolean };
      let stderrRead: { readonly text: string; readonly exceeded: boolean };
      try {
        await child.exited;
        const aborted = abortReason(method, endpoint, {
          timedOut,
          overflowed,
          signalCode: child.signalCode,
          timeoutMs,
          maxOutputBytes,
        });
        if (aborted !== undefined) {
          stdoutReader.cancel();
          stderrReader.cancel();
          return { status: 0, body: null, message: aborted };
        }
        [stdoutRead, stderrRead] = await Promise.all([
          stdoutReader.done,
          stderrReader.done,
        ]);
      } finally {
        clearTimeout(timeoutTimer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
      }

      if (timedOut)
        return {
          status: 0,
          body: null,
          message: `gh api ${method} ${endpoint} timed out after ${String(timeoutMs)} ms`,
        };
      if (overflowed || stdoutRead.exceeded || stderrRead.exceeded)
        return {
          status: 0,
          body: null,
          message: `gh api ${method} ${endpoint} output exceeded ${String(maxOutputBytes)} bytes`,
        };

      return interpretCommandOutput(
        method,
        endpoint,
        child.exitCode,
        stdoutRead.text,
        stderrRead.text,
      );
    },
  };
}
