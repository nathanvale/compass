import type { PortalOrigin, RedactedSession } from "./rules.ts";
import { redactedSessionText } from "./rules.ts";
import type { PortalRequest } from "./session-adapter.ts";

const portalJsonLimitBytes = 10 * 1024 * 1024;
const defaultPortalTimeoutMilliseconds = 15_000;

type PortalJsonOutcome =
  | { readonly kind: "ok"; readonly body: unknown }
  | { readonly kind: "challenged" }
  | { readonly kind: "expired" }
  | { readonly kind: "unavailable"; readonly reason: string };

type PortalStateCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly outcome: { readonly kind: "challenged" } }
  | { readonly ok: false; readonly outcome: { readonly kind: "expired" } }
  | {
      readonly ok: false;
      readonly outcome: {
        readonly kind: "unavailable";
        readonly reason: string;
      };
    };

type PortalJsonRequest = {
  readonly origin: PortalOrigin;
  readonly path: string;
  readonly session: RedactedSession;
  readonly body: unknown;
  readonly signal: AbortSignal;
};

export type PortalAdapter = {
  readonly requestJson: (
    request: PortalJsonRequest,
  ) => Promise<PortalJsonOutcome>;
};

type PortalAdapterSetup = {
  readonly fetchFn: PortalRequest;
  readonly timeoutMilliseconds?: number;
  readonly maxJsonBytes?: number;
};

type BoundedReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

function abortReason(
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal,
  error?: unknown,
): string {
  if (
    timeoutSignal.aborted ||
    (error instanceof Error && error.name === "TimeoutError")
  ) {
    return "Portal request timed out.";
  }
  if (callerSignal.aborted)
    return "Portal request was cancelled before completion.";
  return "Portal could not be reached.";
}

function decodeUtf8Chunks(chunks: readonly Uint8Array[]): BoundedReadResult {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    return { ok: true, text };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { ok: false, reason: "Portal response contained invalid UTF-8." };
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  combinedSignal: AbortSignal,
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal,
): Promise<BoundedReadResult> {
  if (response.body === null) return { ok: true, text: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let finished = false;
  const onAbort = (): void => {
    void reader.cancel().catch((_error: unknown) => undefined);
  };
  combinedSignal.addEventListener("abort", onAbort, { once: true });
  try {
    if (combinedSignal.aborted) {
      await reader.cancel().catch((_error: unknown) => undefined);
      return { ok: false, reason: abortReason(timeoutSignal, callerSignal) };
    }
    while (true) {
      const step = await reader.read();
      if (combinedSignal.aborted) {
        return { ok: false, reason: abortReason(timeoutSignal, callerSignal) };
      }
      if (step.done) {
        finished = true;
        break;
      }
      const chunk: unknown = step.value;
      if (!(chunk instanceof Uint8Array)) {
        await reader.cancel().catch((_error: unknown) => undefined);
        finished = true;
        return {
          ok: false,
          reason: "Portal returned a non-binary response stream.",
        };
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch((_error: unknown) => undefined);
        finished = true;
        return {
          ok: false,
          reason: "Portal response exceeded the 10 MiB JSON limit.",
        };
      }
      chunks.push(chunk);
    }
    if (combinedSignal.aborted) {
      return { ok: false, reason: abortReason(timeoutSignal, callerSignal) };
    }
    return decodeUtf8Chunks(chunks);
  } finally {
    combinedSignal.removeEventListener("abort", onAbort);
    if (!finished) {
      await reader.cancel().catch((_error: unknown) => undefined);
    }
    reader.releaseLock();
  }
}

function isChallengedResponse(response: Response): boolean {
  return (
    response.headers.get("cf-mitigated")?.trim().toLowerCase() === "challenge"
  );
}

function isExpiredStatus(status: number): boolean {
  return status === 401 || status === 403 || (status >= 300 && status < 400);
}

export async function checkPortalState(
  response: Response,
  session: RedactedSession,
): Promise<PortalStateCheck> {
  if (isChallengedResponse(response)) {
    await response.body?.cancel().catch((_error: unknown) => undefined);
    return { ok: false, outcome: { kind: "challenged" } };
  }
  if (isExpiredStatus(response.status)) {
    await response.body?.cancel().catch((_error: unknown) => undefined);
    return { ok: false, outcome: { kind: "expired" } };
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch((_error: unknown) => undefined);
    return {
      ok: false,
      outcome: {
        kind: "unavailable",
        reason: redactedSessionText(
          `Portal responded with HTTP ${String(response.status)}.`,
          session,
        ),
      },
    };
  }
  return { ok: true };
}

export function portalAdapter(setup: PortalAdapterSetup): PortalAdapter {
  const timeoutMilliseconds =
    setup.timeoutMilliseconds ?? defaultPortalTimeoutMilliseconds;
  const maxJsonBytes = setup.maxJsonBytes ?? portalJsonLimitBytes;

  return {
    async requestJson(request): Promise<PortalJsonOutcome> {
      const timeoutController = new AbortController();
      const timer = setTimeout(() => {
        timeoutController.abort(new Error("Portal request timed out."));
      }, timeoutMilliseconds);
      const combinedSignal = AbortSignal.any([
        request.signal,
        timeoutController.signal,
      ]);

      try {
        const response = await setup.fetchFn(
          `${request.origin.value}${request.path}`,
          {
            method: "POST",
            headers: {
              Cookie: request.session.reveal(),
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify(request.body),
            redirect: "manual",
            signal: combinedSignal,
          },
        );

        const checked = await checkPortalState(response, request.session);
        if (!checked.ok) return checked.outcome;

        const read = await readBoundedText(
          response,
          maxJsonBytes,
          combinedSignal,
          timeoutController.signal,
          request.signal,
        );
        if (!read.ok) {
          return {
            kind: "unavailable",
            reason: redactedSessionText(read.reason, request.session),
          };
        }

        try {
          const parsed: unknown = JSON.parse(read.text);
          return { kind: "ok", body: parsed };
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return {
            kind: "unavailable",
            reason: redactedSessionText(
              "Portal returned malformed JSON.",
              request.session,
            ),
          };
        }
      } catch (error) {
        return {
          kind: "unavailable",
          reason: redactedSessionText(
            abortReason(timeoutController.signal, request.signal, error),
            request.session,
          ),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
