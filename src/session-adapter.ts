import type {
  ParsedPath,
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
  StateCapability,
  TransactionProof,
} from "agent-cli-kernel";
import { programDetails } from "agent-cli-kernel/addons/programs";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { PortalOrigin, RefreshMode, RuleCheck } from "./rules.ts";
import {
  RedactedSession,
  readCredentialMapItem,
  redactedSessionText,
} from "./rules.ts";

const keychainService = "compass.session";
const encodedPrefix = "b64:";
const canonicalBase64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const probeTimeoutMilliseconds = 10_000;

export type SessionAdapter = {
  readonly checkWriteReady?: () => RuleCheck<true>;
  readonly read: (
    origin: PortalOrigin,
    programs: ProgramsCapability,
  ) => Promise<RedactedSession | null>;
  readonly write: (
    origin: PortalOrigin,
    session: RedactedSession,
    recorded: RecordedEffect<"session.store">,
    programs: ProgramsCapability,
  ) => Promise<boolean>;
};

type CredentialRefreshResult =
  | { readonly ok: true; readonly session: RedactedSession }
  | { readonly ok: false; readonly reason: string };

export type CredentialRefreshAdapter = (request: {
  readonly origin: PortalOrigin;
  readonly credentialEntry: string;
  readonly refreshMode: RefreshMode;
  readonly programs: ProgramsCapability;
}) => Promise<CredentialRefreshResult>;

type PortalProbeResult =
  | { readonly kind: "valid" }
  | { readonly kind: "expired" }
  | { readonly kind: "unavailable"; readonly reason: string };

export type PortalProbe = (
  origin: PortalOrigin,
  session: RedactedSession,
  signal: AbortSignal,
) => Promise<PortalProbeResult>;

export type PortalRequest = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

function decodeBase64Payload(payload: string): string | null {
  if (
    payload.length === 0 ||
    payload.length % 4 !== 0 ||
    !canonicalBase64Pattern.test(payload)
  )
    return null;
  const decodedBytes = Buffer.from(payload, "base64");
  if (decodedBytes.toString("base64") !== payload) return null;
  return decodedBytes.toString("utf8");
}

function decodeStoredSession(raw: string): RedactedSession | null {
  const trimmed = raw.trim();
  const decoded = trimmed.startsWith(encodedPrefix)
    ? decodeBase64Payload(trimmed.slice(encodedPrefix.length))
    : trimmed;
  if (decoded === null) return null;
  const parsed = RedactedSession.parse(decoded);
  return parsed.ok ? parsed.value : null;
}

function encodeStoredSession(session: RedactedSession): string {
  return `${encodedPrefix}${Buffer.from(session.reveal(), "utf8").toString("base64")}`;
}

function programResultComplete(result: ProgramResult): boolean {
  const details = programDetails(result);
  return (
    result.exitCode === 0 &&
    result.terminationConfirmed &&
    !result.outputTruncated &&
    details !== undefined &&
    !details.timedOut &&
    !details.stdoutTruncated &&
    !details.stderrTruncated
  );
}

export function platformSessionAdapter(
  securityExecutable: () => ParsedPath | null,
): SessionAdapter {
  return {
    checkWriteReady() {
      if (securityExecutable() === null) {
        return {
          ok: false,
          reason: "macOS security executable was not found on PATH",
        };
      }
      return { ok: true, value: true };
    },
    async read(origin, programs) {
      const executable = securityExecutable();
      if (executable === null) return null;
      const result = await programs.inspect({
        executable,
        args: [
          "find-generic-password",
          "-s",
          keychainService,
          "-a",
          origin.value,
          "-w",
        ],
        timeoutMilliseconds: 10_000,
        outputLimitBytes: 65_536,
        shutdownMilliseconds: 1_000,
      });
      if (!programResultComplete(result)) return null;
      return decodeStoredSession(result.stdout);
    },
    async write(origin, session, recorded, programs) {
      const executable = securityExecutable();
      if (executable === null) return false;
      const encoded = encodeStoredSession(session);
      const commandLine = `add-generic-password -U -s "${keychainService}" -a "${origin.value}" -w "${encoded}"\n`;
      const result = await programs.domain(recorded).start({
        executable,
        args: ["-i"],
        input: new TextEncoder().encode(commandLine),
        timeoutMilliseconds: 10_000,
        outputLimitBytes: 4_096,
        shutdownMilliseconds: 1_000,
      });
      return programResultComplete(result);
    },
  };
}

export function credentialRefreshAdapter(
  opExecutable: () => ParsedPath | null,
): CredentialRefreshAdapter {
  return async ({ credentialEntry, refreshMode, programs }) => {
    if (refreshMode === "no-touch") {
      return {
        ok: false,
        reason:
          "No-touch mode requires ProgramRequest.env support in agent-cli-kernel.",
      };
    }
    const checkedEntry = readCredentialMapItem(
      credentialEntry,
      "credentialEntry",
    );
    if (!checkedEntry.ok) {
      return {
        ok: false,
        reason: checkedEntry.reason,
      };
    }
    const executable = opExecutable();
    if (executable === null) {
      return {
        ok: false,
        reason: "1Password CLI executable was not found on PATH.",
      };
    }
    const result = await programs.inspect({
      executable,
      args: ["read", "--", checkedEntry.value],
      timeoutMilliseconds: 30_000,
      outputLimitBytes: 65_536,
      shutdownMilliseconds: 1_000,
    });
    if (!programResultComplete(result)) {
      return {
        ok: false,
        reason: "1Password did not return a complete session cookie.",
      };
    }
    const parsed = RedactedSession.parse(result.stdout);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    return { ok: true, session: parsed.value };
  };
}

export function portalSessionProbe(fetchFn: PortalRequest): PortalProbe {
  return async (origin, session, signal) => {
    const combined = AbortSignal.any([
      signal,
      AbortSignal.timeout(probeTimeoutMilliseconds),
    ]);
    try {
      const response = await fetchFn(
        `${origin.value}/Services/Mobile.svc/GetCurrentUserDetails`,
        {
          method: "GET",
          headers: {
            Cookie: session.reveal(),
            Accept: "application/json",
          },
          redirect: "manual",
          signal: combined,
        },
      );
      await response.body?.cancel();
      if (response.status >= 200 && response.status < 300)
        return { kind: "valid" };
      if (
        response.status === 401 ||
        response.status === 403 ||
        (response.status >= 300 && response.status < 400)
      )
        return { kind: "expired" };
      return {
        kind: "unavailable",
        reason: redactedSessionText(
          `Portal responded with HTTP ${String(response.status)}.`,
          session,
        ),
      };
    } catch {
      return {
        kind: "unavailable",
        reason: redactedSessionText("Portal could not be reached.", session),
      };
    }
  };
}

type SessionRecordOutcome =
  | { readonly kind: "completed"; readonly proof: TransactionProof }
  | {
      readonly kind: "refused";
      readonly causeCode:
        | "DOMAIN_COMPASS_HELD"
        | "DOMAIN_COMPASS_UNRESOLVED"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE";
      readonly reason: string;
    }
  | { readonly kind: "unconfirmed"; readonly proof: TransactionProof };

export async function recordSessionAdapter(request: {
  readonly command: string;
  readonly origin: PortalOrigin;
  readonly session: RedactedSession;
  readonly facts: Readonly<Record<string, string>>;
  readonly state: ReturnType<typeof stateAddon>;
  readonly stateCapability: StateCapability<"session.store">;
  readonly sessionAdapter: SessionAdapter;
  readonly programs: ProgramsCapability;
}): Promise<SessionRecordOutcome> {
  const writeReady = request.sessionAdapter.checkWriteReady?.();
  if (writeReady !== undefined && !writeReady.ok) {
    return {
      kind: "refused",
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      reason: writeReady.reason,
    };
  }
  const outcome = await request.state.transaction(
    request.stateCapability,
    {
      command: request.command,
      scope: {
        resources: [{ resource: "portal", key: request.origin.value }],
      },
      facts: request.facts,
    },
    async (transaction) => {
      await transaction.record(
        "session.store",
        async (recorded) =>
          await request.sessionAdapter.write(
            request.origin,
            request.session,
            recorded,
            request.programs,
          ),
        async (written) => {
          if (!written) return false;
          const stored = await request.sessionAdapter.read(
            request.origin,
            request.programs,
          );
          return (
            stored !== null && stored.reveal() === request.session.reveal()
          );
        },
      );
    },
  );
  if (outcome.kind !== "ran") {
    const causeCode =
      outcome.kind === "held-lock"
        ? "DOMAIN_COMPASS_HELD"
        : outcome.kind === "unresolved-case"
          ? "DOMAIN_COMPASS_UNRESOLVED"
          : "DOMAIN_COMPASS_STATE_UNAVAILABLE";
    return { kind: "refused", causeCode, reason: outcome.kind };
  }
  if (outcome.proof.transactionState === "unchanged") {
    return {
      kind: "refused",
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      reason: "unchanged",
    };
  }
  if (outcome.proof.transactionState !== "completed") {
    return { kind: "unconfirmed", proof: outcome.proof };
  }
  return { kind: "completed", proof: outcome.proof };
}
