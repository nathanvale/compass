import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import type { buildCli } from "../../src/commands.ts";
import type { RedactedSession } from "../../src/rules.ts";
import type {
  PortalRequest,
  SessionAdapter,
} from "../../src/session-adapter.ts";

export const exampleOrigin = "https://example-vic.compass.education";
export const syntheticCookie =
  "ASP.NET_SessionId=synthetic-secret-cookie-88421";
export const refreshedCookie =
  "ASP.NET_SessionId=synthetic-refreshed-cookie-99204";

export function writeSecureConfig(
  root: string,
  portalJson: unknown,
  credentialMap?: unknown,
): string {
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  chmodSync(configDir, 0o700);
  const portalPath = join(configDir, "portal.json");
  writeFileSync(portalPath, JSON.stringify(portalJson, null, 2), {
    mode: 0o600,
  });
  chmodSync(portalPath, 0o600);
  if (credentialMap !== undefined) {
    const mapPath = join(configDir, "1password.json");
    writeFileSync(mapPath, JSON.stringify(credentialMap, null, 2), {
      mode: 0o600,
    });
    chmodSync(mapPath, 0o600);
  }
  return configDir;
}

export function createMemorySessionAdapter(options?: {
  readonly failReadBack?: boolean;
}): SessionAdapter {
  const stored = new Map<string, RedactedSession>();
  return {
    read(origin) {
      if (options?.failReadBack) return Promise.resolve(null);
      return Promise.resolve(stored.get(origin.value) ?? null);
    },
    write(origin, session) {
      stored.set(origin.value, session);
      return Promise.resolve(true);
    },
  };
}

export function startLoopbackPortal(
  servers: Array<ReturnType<typeof Bun.serve>>,
  handler: (request: Request) => Response | Promise<Response>,
): PortalRequest {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  servers.push(server);
  const loopbackOrigin = `http://127.0.0.1:${String(server.port)}`;
  return (input: string, init?: RequestInit): Promise<Response> => {
    const rewritten = input.startsWith(exampleOrigin)
      ? `${loopbackOrigin}${input.slice(exampleOrigin.length)}`
      : input;
    return fetch(rewritten, init);
  };
}

export async function runFullEnvelope(
  cli: ReturnType<typeof buildCli>,
  argv: readonly string[],
) {
  const ran = await runInProcess(cli.contract, cli.setup)(argv);
  if (ran.kind !== "envelope")
    throw new Error(`Expected envelope result, got ${ran.kind}.`);
  return ran.envelope;
}

export async function runEnvelope(
  cli: ReturnType<typeof buildCli>,
  argv: readonly string[],
) {
  const envelope = await runFullEnvelope(cli, argv);
  return envelope.result;
}
