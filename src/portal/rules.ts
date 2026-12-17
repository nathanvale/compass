export type RuleCheck<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export type RefreshMode = "touch-id" | "no-touch";

type SourceLocator = `compass:v1:${"feed" | "attachment"}:${number}`;

const inspectSymbol = Symbol.for("nodejs.util.inspect.custom");
const redactedLabel = "[REDACTED]";
const controlCharacterPattern = /\p{Cc}/u;
const whitespacePattern = /\s/;
const credentialEntryPrefix = "op://";

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

export function readRuleRecord(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  if (!Object.hasOwn(value, key)) return undefined;
  return new Map(Object.entries(value)).get(key);
}

function parsePositiveInteger(raw: unknown, label: string): RuleCheck<number> {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0
      ? succeed(raw)
      : fail(`${label} must be a positive safe integer.`);
  }
  if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0
      ? succeed(parsed)
      : fail(`${label} must be a positive safe integer.`);
  }
  return fail(`${label} must be a positive safe integer.`);
}

function hasRawOriginExtras(trimmed: string): boolean {
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\"))
    return true;
  const schemeSplit = trimmed.indexOf("://");
  if (schemeSplit <= 0) return false;
  const afterScheme = trimmed.slice(schemeSplit + 3);
  const slashIndex = afterScheme.indexOf("/");
  return slashIndex !== -1 && slashIndex !== afterScheme.length - 1;
}

function hasParsedOriginExtras(parsed: URL): boolean {
  return (
    (parsed.pathname !== "/" && parsed.pathname.length > 0) ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  );
}

export class PortalOrigin {
  readonly #origin: string;
  readonly value: string;
  readonly toString: () => string;
  readonly toJSON: () => string;

  private constructor(origin: string) {
    this.#origin = origin;
    this.value = origin;
    this.toString = (): string => this.#origin;
    this.toJSON = (): string => this.#origin;
  }

  static readonly parse = (raw: unknown): RuleCheck<PortalOrigin> => {
    if (typeof raw !== "string")
      return fail("Portal origin must be a non-empty HTTPS origin.");
    if (controlCharacterPattern.test(raw))
      return fail("Portal origin must not contain control characters.");
    const trimmed = raw.trim();
    if (trimmed.length === 0)
      return fail("Portal origin must be a non-empty HTTPS origin.");
    if (hasRawOriginExtras(trimmed))
      return fail("Portal origin must not include a path, query, or fragment.");
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return fail("Portal origin is not a valid HTTPS origin.");
    }
    if (parsed.protocol !== "https:")
      return fail("Portal origin must use the https protocol.");
    if (parsed.username.length > 0 || parsed.password.length > 0)
      return fail("Portal origin must not include credentials.");
    if (hasParsedOriginExtras(parsed))
      return fail("Portal origin must not include a path, query, or fragment.");
    return succeed(new PortalOrigin(parsed.origin));
  };
}

export class DownloadPath {
  readonly #path: string;
  readonly value: string;
  readonly toString: () => string;
  readonly toJSON: () => string;

  private constructor(path: string) {
    this.#path = path;
    this.value = path;
    this.toString = (): string => this.#path;
    this.toJSON = (): string => this.#path;
  }

  static readonly parse = (raw: unknown): RuleCheck<DownloadPath> => {
    if (typeof raw !== "string")
      return fail("Download path must be a relative Compass download path.");
    const downloadPrefix = "/Services/FileDownload/";
    const rawPathname = raw.split("?")[0] ?? "";
    const rawSegments = rawPathname.split("/");
    if (
      !raw.startsWith(downloadPrefix) ||
      raw.startsWith("//") ||
      raw.includes("\\") ||
      raw.includes("#") ||
      rawSegments.includes("..") ||
      /%2e|%2f|%5c/i.test(raw) ||
      controlCharacterPattern.test(raw)
    )
      return fail("Download path must start with /Services/FileDownload/.");
    let resolved: URL;
    try {
      resolved = new URL(raw, "https://compass.invalid");
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return fail("Download path must be a valid relative download path.");
    }
    if (
      resolved.origin !== "https://compass.invalid" ||
      resolved.hash !== "" ||
      !resolved.pathname.startsWith(downloadPrefix) ||
      resolved.pathname.length <= downloadPrefix.length
    )
      return fail("Download path must stay within /Services/FileDownload/.");
    return succeed(new DownloadPath(raw));
  };
}

export class FeedItemId {
  readonly #id: number;
  readonly value: number;
  readonly toSourceLocator: () => SourceLocator;

  private constructor(id: number) {
    this.#id = id;
    this.value = id;
    this.toSourceLocator = (): SourceLocator => `compass:v1:feed:${this.#id}`;
  }

  static readonly parse = (raw: unknown): RuleCheck<FeedItemId> => {
    const parsed = parsePositiveInteger(raw, "Feed item ID");
    return parsed.ok ? succeed(new FeedItemId(parsed.value)) : parsed;
  };
}

export class AttachmentId {
  readonly #id: number;
  readonly value: number;
  readonly toSourceLocator: () => SourceLocator;

  private constructor(id: number) {
    this.#id = id;
    this.value = id;
    this.toSourceLocator = (): SourceLocator =>
      `compass:v1:attachment:${this.#id}`;
  }

  static readonly parse = (raw: unknown): RuleCheck<AttachmentId> => {
    const parsed = parsePositiveInteger(raw, "Attachment ID");
    return parsed.ok ? succeed(new AttachmentId(parsed.value)) : parsed;
  };
}

export class AlertId {
  readonly #id: number;
  readonly value: number;

  private constructor(id: number) {
    this.#id = id;
    this.value = this.#id;
  }

  static readonly parse = (raw: unknown): RuleCheck<AlertId> => {
    const parsed = parsePositiveInteger(raw, "Alert ID");
    return parsed.ok ? succeed(new AlertId(parsed.value)) : parsed;
  };
}

export class RedactedSession {
  readonly #cookie: string;
  readonly reveal: () => string;
  readonly toString: () => string;
  readonly toJSON: () => string;
  readonly valueOf: () => string;
  readonly [inspectSymbol]: () => string;

  private constructor(cookie: string) {
    this.#cookie = cookie;
    this.reveal = (): string => this.#cookie;
    this.toString = (): string => redactedLabel;
    this.toJSON = (): string => redactedLabel;
    this.valueOf = (): string => redactedLabel;
    this[inspectSymbol] = (): string => redactedLabel;
  }

  static readonly parse = (raw: unknown): RuleCheck<RedactedSession> => {
    if (typeof raw !== "string")
      return fail("Session cookie must be a non-empty string.");
    const trimmed = raw.trim();
    if (trimmed.length === 0 || controlCharacterPattern.test(trimmed))
      return fail(
        "Session cookie must be non-empty and free of control characters.",
      );
    return succeed(new RedactedSession(trimmed));
  };
}

export type PortalConfig =
  | {
      readonly kind: "browser-cookie-only";
      readonly portalOrigin: PortalOrigin;
    }
  | {
      readonly kind: "one-password";
      readonly portalOrigin: PortalOrigin;
      readonly credentialLabel: string;
      readonly refreshMode: RefreshMode;
    };

function parseRefreshMode(raw: unknown): RuleCheck<RefreshMode> {
  if (raw === "touch-id" || raw === "no-touch") return succeed(raw);
  return fail("Refresh mode must be touch-id or no-touch.");
}

function parseCredentialLabel(raw: unknown): RuleCheck<string> {
  if (typeof raw !== "string")
    return fail("Credential label must be a non-empty string.");
  const trimmed = raw.trim();
  if (trimmed.length === 0 || controlCharacterPattern.test(trimmed))
    return fail("Credential label must be a non-empty string.");
  return succeed(trimmed);
}

export function readPortalConfig(raw: unknown): RuleCheck<PortalConfig> {
  const kind = readRuleRecord(raw, "kind");
  const originResult = PortalOrigin.parse(readRuleRecord(raw, "portalOrigin"));
  if (!originResult.ok) return originResult;
  if (kind === "browser-cookie-only") {
    return succeed({
      kind: "browser-cookie-only",
      portalOrigin: originResult.value,
    });
  }
  if (kind === "one-password") {
    const labelResult = parseCredentialLabel(
      readRuleRecord(raw, "credentialLabel"),
    );
    if (!labelResult.ok) return labelResult;
    const modeResult = parseRefreshMode(readRuleRecord(raw, "refreshMode"));
    if (!modeResult.ok) return modeResult;
    return succeed({
      kind: "one-password",
      portalOrigin: originResult.value,
      credentialLabel: labelResult.value,
      refreshMode: modeResult.value,
    });
  }
  return fail(
    "Portal config kind must be browser-cookie-only or one-password.",
  );
}

export function readCredentialMapItem(
  raw: unknown,
  label: string,
): RuleCheck<string> {
  if (typeof raw !== "string")
    return fail(
      `Credential map entry for ${label} must be an op://<vault>/<item>/<field> reference.`,
    );
  if (
    raw.length === 0 ||
    raw.startsWith("-") ||
    whitespacePattern.test(raw) ||
    controlCharacterPattern.test(raw) ||
    !raw.startsWith(credentialEntryPrefix)
  )
    return fail(
      `Credential map entry for ${label} must be an op://<vault>/<item>/<field> reference without whitespace or control characters.`,
    );
  const segments = raw.slice(credentialEntryPrefix.length).split("/");
  if (
    segments.length !== 3 ||
    segments.some((segment) => segment.length === 0 || segment.startsWith("-"))
  )
    return fail(
      `Credential map entry for ${label} must have 3 non-empty segments (op://<vault>/<item>/<field>).`,
    );
  return succeed(raw);
}

export function readCredentialMap(
  raw: unknown,
): RuleCheck<ReadonlyMap<string, string>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return fail("Credential map must be a JSON object.");
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    const label = parseCredentialLabel(key);
    if (!label.ok) return label;
    if (map.has(label.value))
      return fail(
        `Duplicate credential label ${label.value} in credential map.`,
      );
    const entry = readCredentialMapItem(value, label.value);
    if (!entry.ok) return entry;
    map.set(label.value, entry.value);
  }
  return succeed(map);
}

export function redactedSessionText(
  text: string,
  session: RedactedSession,
): string {
  const secret = session.reveal();
  if (secret.length === 0) return text;
  const encoded = encodeURIComponent(secret);
  const withoutRaw = text.split(secret).join(redactedLabel);
  return encoded === secret
    ? withoutRaw
    : withoutRaw.split(encoded).join(redactedLabel);
}

export function readCauseCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return "UNKNOWN";
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" ? code : "UNKNOWN";
}

export type FeedAttachmentKind = "document" | "image" | "unknown";

export type FeedAttachment = {
  readonly attachmentId: number;
  readonly locator: `compass:v1:attachment:${number}`;
  readonly name: string;
  readonly path: string;
  readonly kind: FeedAttachmentKind;
};

export type FeedItem = {
  readonly feedItemId: number;
  readonly locator: `compass:v1:feed:${number}`;
  readonly title: string;
  readonly bodyText: string;
  readonly bodyHtml: string;
  readonly occurred: string;
  readonly authorName: string;
  readonly priority: "normal" | "high";
  readonly readState: "read" | "unread";
  readonly tags: readonly string[];
  readonly attachments: readonly FeedAttachment[];
};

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
