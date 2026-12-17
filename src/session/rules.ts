import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type {
  PortalOrigin,
  RedactedSession,
  RuleCheck,
} from "../portal/rules.ts";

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

export type PortalRequest = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;
