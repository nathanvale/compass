import type {
  ParsedPath,
  ProgramsCapability,
  RecordedEffect,
  StateCapability,
  TransactionProof,
} from "agent-cli-kernel";
import { programDetails } from "agent-cli-kernel/addons/programs";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { PortalOrigin, RefreshMode } from "./rules.ts";
import { RedactedSession, redactedSessionText } from "./rules.ts";

const keychainService = "compass.session";
const encodedPrefix = "b64:";
const probeTimeoutMilliseconds = 10_000;

export type SessionAdapter = {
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

function decodeStoredSession(raw: string): RedactedSession | null {
  const trimmed = raw.trim();
  const decoded = trimmed.startsWith(encodedPrefix)
    ? Buffer.from(trimmed.slice(encodedPrefix.length), "base64").toString(
        "utf8",
      )
    : trimmed;
  const parsed = RedactedSession.parse(decoded);
  return parsed.ok ? parsed.value : null;
}

function encodeStoredSession(session: RedactedSession): string {
  return `${encodedPrefix}${Buffer.from(session.reveal(), "utf8").toString("base64")}`;
}

export function platformSessionAdapter(
  securityExecutable: () => ParsedPath | null,
): SessionAdapter {
  return {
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
      const details = programDetails(result);
      if (
        result.exitCode !== 0 ||
        !result.terminationConfirmed ||
        details === undefined ||
        details.timedOut
      )
        return null;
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
      const details = programDetails(result);
      return (
        result.exitCode === 0 &&
        result.terminationConfirmed &&
        details !== undefined &&
        !details.timedOut
      );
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
    const executable = opExecutable();
    if (executable === null) {
      return {
        ok: false,
        reason: "1Password CLI executable was not found on PATH.",
      };
    }
    const result = await programs.inspect({
      executable,
      args: ["read", "--", credentialEntry],
      timeoutMilliseconds: 30_000,
      outputLimitBytes: 65_536,
      shutdownMilliseconds: 1_000,
    });
    const details = programDetails(result);
    if (
      result.exitCode !== 0 ||
      !result.terminationConfirmed ||
      details === undefined ||
      details.timedOut
    ) {
      return {
        ok: false,
        reason: "1Password did not return a session cookie.",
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
  const outcome = await request.state.transaction(
    request.stateCapability,
    {
      command: request.command,
      scope: {
        resources: [{ resource: "portal", key: request.origin.value }],
      },
      facts: request.facts,
      supersedeUnresolved: true,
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
