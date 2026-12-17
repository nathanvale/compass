import type { PortalRequest } from "../session/rules.ts";
import { checkPortalState } from "./adapter.ts";
import type { PortalOrigin, RedactedSession } from "./rules.ts";
import { redactedSessionText } from "./rules.ts";

const probeTimeoutMilliseconds = 10_000;

type PortalProbeResult =
  | { readonly kind: "valid" }
  | { readonly kind: "challenged" }
  | { readonly kind: "expired" }
  | { readonly kind: "unavailable"; readonly reason: string };

export type PortalProbe = (
  origin: PortalOrigin,
  session: RedactedSession,
  signal: AbortSignal,
) => Promise<PortalProbeResult>;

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
      const checked = await checkPortalState(response, session);
      if (!checked.ok) return checked.outcome;
      await response.body?.cancel().catch((_error: unknown) => undefined);
      return { kind: "valid" };
    } catch (error) {
      const reason =
        error instanceof Error && error.name === "TimeoutError"
          ? "Portal probe timed out."
          : "Portal could not be reached.";
      return {
        kind: "unavailable",
        reason: redactedSessionText(reason, session),
      };
    }
  };
}
