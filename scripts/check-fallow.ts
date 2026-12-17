import { constants } from "node:os";
import { runEntry } from "./refusal-entry.ts";

const check = "quality:fallow";
const maxReportBytes = 64 * 1024 * 1024;

type Env = Readonly<Record<string, string | undefined>>;

type FallowRun = {
  readonly report: Uint8Array;
  readonly truncated: boolean;
  readonly code: number;
};

function utf8SequenceLength(lead: number): number {
  if ((lead & 0x80) === 0) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 0;
}

export function trimUtf8Boundary(bytes: Uint8Array): Uint8Array {
  const length = bytes.byteLength;
  if (length === 0) return bytes;
  let end = length;
  while (end > 0) {
    const byte = bytes[end - 1];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end -= 1;
  }
  if (end === 0) return bytes.subarray(0, 0);
  const lead = bytes[end - 1];
  if (lead === undefined) return bytes.subarray(0, 0);
  const expected = utf8SequenceLength(lead);
  const available = length - (end - 1);
  if (expected === 0 || available < expected) return bytes.subarray(0, end - 1);
  return bytes;
}

async function readReport(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number = maxReportBytes,
): Promise<{ readonly report: Uint8Array; readonly truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  for await (const chunk of stream) {
    const room = maxBytes - kept;
    if (chunk.byteLength > room) truncated = true;
    if (room > 0) {
      const part = chunk.byteLength <= room ? chunk : chunk.subarray(0, room);
      chunks.push(part);
      kept += part.byteLength;
    }
  }
  const combined = Buffer.concat(chunks);
  return {
    report: truncated ? trimUtf8Boundary(combined) : combined,
    truncated,
  };
}

function exitCodeOf(
  code: number | null,
  signal: NodeJS.Signals | number | null,
): number {
  if (typeof signal === "number") return 128 + signal;
  if (signal !== null) return 128 + constants.signals[signal];
  return code ?? 1;
}

export async function runFallow(
  root: string,
  env: Env,
  maxBytes: number = maxReportBytes,
): Promise<FallowRun> {
  const child = Bun.spawn([process.execPath, "run", "--silent", check], {
    cwd: root,
    env: { ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { report, truncated } = await readReport(child.stdout, maxBytes);
    await child.exited;
    return {
      report,
      truncated,
      code: exitCodeOf(child.exitCode, child.signalCode),
    };
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  }
}

export async function runFallowCheck(
  root: string,
  env: Env,
  options: {
    readonly maxBytes?: number;
    readonly writeStdout?: (data: Uint8Array) => Promise<void> | void;
    readonly writeStderr?: (text: string) => Promise<void> | void;
  } = {},
): Promise<number> {
  const maxBytes = options.maxBytes ?? maxReportBytes;
  const writeStdout =
    options.writeStdout ??
    (async (data: Uint8Array) => {
      await Bun.write(Bun.stdout, data);
    });
  const writeStderr =
    options.writeStderr ??
    (async (text: string) => {
      await Bun.write(Bun.stderr, text);
    });
  const run = await runFallow(root, env, maxBytes);
  if (run.code !== 0 || run.truncated) {
    await writeStdout(run.report);
    if (run.truncated)
      await writeStderr(
        `${check}: the report passed ${maxBytes} bytes and was cut. Repair: run bun run ${check} for the whole report.\n`,
      );
  }
  return run.code !== 0 ? run.code : run.truncated ? 1 : 0;
}

if (import.meta.main)
  await runEntry(
    {
      check,
      repair: `run bun run ${check} again from the repository root; if the same error returns, check what holds or closes Fallow's standard output pipe.`,
    },
    async () => await runFallowCheck(process.cwd(), process.env),
  );
