import { isAbsolute, normalize } from "node:path";
import type { RuleCheck } from "../portal/rules.ts";
import { readRuleRecord } from "../portal/rules.ts";

const controlCharacterPattern = /\p{Cc}/u;
const whitespacePattern = /\s/;
const nonNegativeIntegerPattern = /^(?:0|[1-9][0-9]*)$/;
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const fingerprintPattern = /^[0-9a-f]{64}$/;
const mailMessageIdPattern = /^<[^\s<>@]+@[^\s<>@]+>$/;
const maxEpochMs = 8_640_000_000_000_000;

const allowedTopLevelKeys = new Set([
  "provider",
  "compassSchoolIds",
  "directSchoolDomains",
  "ownAddresses",
  "excludeSenderAddresses",
]);

const allowedGogProviderKeys = new Set([
  "kind",
  "account",
  "client",
  "dkimPolicy",
]);

const allowedFolderProviderKeys = new Set(["kind", "folderPath", "dkimPolicy"]);

type DkimPolicy = "require-gmail-topmost" | "if-present";

function fail(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

function succeed<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

function checkAllowedKeys(
  raw: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): RuleCheck<true> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return fail(`${label} must be a JSON object.`);
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null)
    return fail(`${label} must be a JSON object.`);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key))
      return fail(`${label} contains unrecognized key "${key}".`);
  }
  return succeed(true);
}

function parseTokenIdentifier(raw: unknown, label: string): RuleCheck<string> {
  if (typeof raw !== "string")
    return fail(`${label} must be a non-empty string.`);
  if (controlCharacterPattern.test(raw) || whitespacePattern.test(raw))
    return fail(`${label} must not contain whitespace or control characters.`);
  if (raw.length === 0) return fail(`${label} must be non-empty.`);
  if (raw.startsWith("-")) return fail(`${label} must not start with "-".`);
  return succeed(raw);
}

function isValidDomainText(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > 253) return false;
  if (!candidate.includes(".")) return false;
  return candidate.split(".").every((label) => domainLabelPattern.test(label));
}

abstract class BrandedText {
  readonly #text: string;
  readonly value: string;
  readonly toString: () => string;
  readonly toJSON: () => string;

  protected constructor(text: string) {
    this.#text = text;
    this.value = text;
    this.toString = (): string => this.#text;
    this.toJSON = (): string => this.#text;
  }
}

export class SchoolId extends BrandedText {
  readonly #schoolBrand = "SchoolId";

  private constructor(id: string) {
    super(id);
    void this.#schoolBrand;
  }

  static readonly parse = (raw: unknown): RuleCheck<SchoolId> => {
    const parsed = parseTokenIdentifier(raw, "School ID");
    return parsed.ok ? succeed(new SchoolId(parsed.value)) : parsed;
  };
}

export class SchoolDomain extends BrandedText {
  readonly #domainBrand = "SchoolDomain";

  private constructor(domain: string) {
    super(domain);
    void this.#domainBrand;
  }

  static readonly parse = (raw: unknown): RuleCheck<SchoolDomain> => {
    if (typeof raw !== "string")
      return fail("School domain must be a non-empty domain string.");
    if (controlCharacterPattern.test(raw) || whitespacePattern.test(raw))
      return fail(
        "School domain must not contain whitespace or control characters.",
      );
    const lowered = raw.toLowerCase();
    if (!isValidDomainText(lowered))
      return fail("School domain must be a valid DNS domain.");
    return succeed(new SchoolDomain(lowered));
  };
}

export class MailAddress extends BrandedText {
  readonly #addressBrand = "MailAddress";

  private constructor(address: string) {
    super(address);
    void this.#addressBrand;
  }

  static readonly parse = (raw: unknown): RuleCheck<MailAddress> => {
    if (typeof raw !== "string")
      return fail("Mail address must be a non-empty email address.");
    if (controlCharacterPattern.test(raw) || whitespacePattern.test(raw))
      return fail(
        "Mail address must not contain whitespace or control characters.",
      );
    if (raw.length === 0 || raw.startsWith("-"))
      return fail('Mail address must be non-empty and not start with "-".');
    const lowered = raw.toLowerCase();
    const parts = lowered.split("@");
    const localPart = parts[0] ?? "";
    const domainPart = parts[1] ?? "";
    if (
      parts.length !== 2 ||
      localPart.length === 0 ||
      !isValidDomainText(domainPart)
    )
      return fail("Mail address must be a valid local@domain address.");
    return succeed(new MailAddress(lowered));
  };
}

export class EpochMs {
  readonly #ms: number;
  readonly value: number;
  readonly toJSON: () => number;

  private constructor(ms: number) {
    this.#ms = ms;
    this.value = ms;
    this.toJSON = (): number => this.#ms;
  }

  static readonly parse = (raw: unknown): RuleCheck<EpochMs> => {
    if (typeof raw === "number") {
      return Number.isSafeInteger(raw) && raw >= 0 && raw <= maxEpochMs
        ? succeed(new EpochMs(raw))
        : fail(
            "EpochMs must be a non-negative integer within ECMAScript Date range.",
          );
    }
    if (typeof raw === "string" && nonNegativeIntegerPattern.test(raw)) {
      const parsed = Number(raw);
      return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= maxEpochMs
        ? succeed(new EpochMs(parsed))
        : fail(
            "EpochMs must be a non-negative integer within ECMAScript Date range.",
          );
    }
    return fail(
      "EpochMs must be a non-negative integer within ECMAScript Date range.",
    );
  };
}

export class ByteLimit {
  readonly #bytes: number;
  readonly value: number;
  readonly toJSON: () => number;

  private constructor(bytes: number) {
    this.#bytes = bytes;
    this.value = bytes;
    this.toJSON = (): number => this.#bytes;
  }

  static readonly parse = (raw: unknown): RuleCheck<ByteLimit> => {
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0)
      return succeed(new ByteLimit(raw));
    return fail("ByteLimit must be a positive safe integer.");
  };
}

export class SourceMessageId extends BrandedText {
  readonly #sourceMessageBrand = "SourceMessageId";

  private constructor(id: string) {
    super(id);
    void this.#sourceMessageBrand;
  }

  static readonly parse = (raw: unknown): RuleCheck<SourceMessageId> => {
    const parsed = parseTokenIdentifier(raw, "Source message ID");
    return parsed.ok ? succeed(new SourceMessageId(parsed.value)) : parsed;
  };
}

export class MailMessageId extends BrandedText {
  readonly #mailMessageBrand = "MailMessageId";

  private constructor(id: string) {
    super(id);
    void this.#mailMessageBrand;
  }

  static readonly parse = (raw: unknown): RuleCheck<MailMessageId> => {
    if (typeof raw !== "string")
      return fail("Mail message ID must be a non-empty string.");
    const trimmed = raw.trim();
    if (
      controlCharacterPattern.test(trimmed) ||
      !mailMessageIdPattern.test(trimmed)
    )
      return fail(
        "Mail message ID must be a valid RFC 5322 angle-bracket <local@domain> identifier.",
      );
    return succeed(new MailMessageId(trimmed));
  };
}

export class PortalStubId extends BrandedText {
  readonly #portalStubBrand = "PortalStubId";

  private constructor(id: string) {
    super(id);
    void this.#portalStubBrand;
  }

  static readonly parse = (raw: unknown): RuleCheck<PortalStubId> => {
    const parsed = parseTokenIdentifier(raw, "Portal stub ID");
    return parsed.ok ? succeed(new PortalStubId(parsed.value)) : parsed;
  };
}

export class ContentFingerprint extends BrandedText {
  readonly #fingerprintBrand = "ContentFingerprint";

  private constructor(fingerprint: string) {
    super(fingerprint);
    void this.#fingerprintBrand;
  }

  static readonly parse = (raw: unknown): RuleCheck<ContentFingerprint> => {
    if (typeof raw !== "string" || !fingerprintPattern.test(raw))
      return fail(
        "Content fingerprint must be a 64-character lowercase hex SHA-256 string.",
      );
    return succeed(new ContentFingerprint(raw));
  };
}

export type MailAttachmentKey =
  | { readonly kind: "mime"; readonly partId: string }
  | { readonly kind: "portal-download"; readonly downloadUuid: string };

export type MailConfig = {
  readonly provider:
    | {
        readonly kind: "gog";
        readonly account: MailAddress;
        readonly client?: string;
        readonly dkimPolicy: DkimPolicy;
      }
    | {
        readonly kind: "eml-folder";
        readonly folderPath: string;
        readonly dkimPolicy: DkimPolicy;
      };
  readonly compassSchoolIds: readonly [SchoolId, ...SchoolId[]];
  readonly directSchoolDomains: readonly SchoolDomain[];
  readonly ownAddresses: readonly MailAddress[];
  readonly excludeSenderAddresses: readonly MailAddress[];
};

function parseDkimPolicy(
  raw: unknown,
  fallback: DkimPolicy,
): RuleCheck<DkimPolicy> {
  if (raw === undefined) return succeed(fallback);
  if (raw === "require-gmail-topmost" || raw === "if-present")
    return succeed(raw);
  return fail('dkimPolicy must be "require-gmail-topmost" or "if-present".');
}

function parseGogProvider(raw: unknown): RuleCheck<MailConfig["provider"]> {
  const keyCheck = checkAllowedKeys(
    raw,
    allowedGogProviderKeys,
    "mail.json provider",
  );
  if (!keyCheck.ok) return keyCheck;
  const account = MailAddress.parse(readRuleRecord(raw, "account"));
  if (!account.ok) return account;
  const rawClient = readRuleRecord(raw, "client");
  const parsedClient =
    rawClient === undefined
      ? succeed<string | undefined>(undefined)
      : parseTokenIdentifier(rawClient, "provider.client");
  if (!parsedClient.ok) return parsedClient;
  const dkimPolicy = parseDkimPolicy(
    readRuleRecord(raw, "dkimPolicy"),
    "require-gmail-topmost",
  );
  if (!dkimPolicy.ok) return dkimPolicy;
  return succeed({
    kind: "gog",
    account: account.value,
    ...(parsedClient.value === undefined ? {} : { client: parsedClient.value }),
    dkimPolicy: dkimPolicy.value,
  });
}

function parseFolderProvider(raw: unknown): RuleCheck<MailConfig["provider"]> {
  const keyCheck = checkAllowedKeys(
    raw,
    allowedFolderProviderKeys,
    "mail.json provider",
  );
  if (!keyCheck.ok) return keyCheck;
  const rawFolder = readRuleRecord(raw, "folderPath");
  if (
    typeof rawFolder !== "string" ||
    rawFolder.trim().length === 0 ||
    controlCharacterPattern.test(rawFolder) ||
    !isAbsolute(rawFolder.trim())
  )
    return fail("provider.folderPath must be an absolute path.");
  const dkimPolicy = parseDkimPolicy(
    readRuleRecord(raw, "dkimPolicy"),
    "if-present",
  );
  if (!dkimPolicy.ok) return dkimPolicy;
  return succeed({
    kind: "eml-folder",
    folderPath: normalize(rawFolder.trim()),
    dkimPolicy: dkimPolicy.value,
  });
}

function parseProvider(raw: unknown): RuleCheck<MailConfig["provider"]> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return fail("mail.json provider must be a JSON object.");
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null)
    return fail("mail.json provider must be a JSON object.");
  const kind = readRuleRecord(raw, "kind");
  if (kind === "gog") return parseGogProvider(raw);
  if (kind === "eml-folder") return parseFolderProvider(raw);
  return fail('mail.json provider.kind must be "gog" or "eml-folder".');
}

function parseArrayOf<T>(
  raw: unknown,
  label: string,
  parser: (item: unknown) => RuleCheck<T>,
): RuleCheck<readonly T[]> {
  if (!Array.isArray(raw)) return fail(`${label} must be an array.`);
  const results: T[] = [];
  for (const item of raw) {
    const parsed = parser(item);
    if (!parsed.ok) return fail(`${label}: ${parsed.reason}`);
    results.push(parsed.value);
  }
  return succeed(results);
}

function parseOptionalArrayOf<T>(
  raw: unknown,
  label: string,
  parser: (item: unknown) => RuleCheck<T>,
  fallback: readonly T[],
): RuleCheck<readonly T[]> {
  if (raw === undefined) return succeed(fallback);
  return parseArrayOf(raw, label, parser);
}

export function readMailConfig(raw: unknown): RuleCheck<MailConfig> {
  const keyCheck = checkAllowedKeys(raw, allowedTopLevelKeys, "mail.json");
  if (!keyCheck.ok) return keyCheck;

  const provider = parseProvider(readRuleRecord(raw, "provider"));
  if (!provider.ok) return provider;

  const schoolIds = parseArrayOf(
    readRuleRecord(raw, "compassSchoolIds"),
    "compassSchoolIds",
    SchoolId.parse,
  );
  if (!schoolIds.ok) return schoolIds;
  const [firstSchool, ...otherSchools] = schoolIds.value;
  if (firstSchool === undefined)
    return fail("compassSchoolIds must contain at least one School ID.");

  const directSchoolDomains = parseOptionalArrayOf(
    readRuleRecord(raw, "directSchoolDomains"),
    "directSchoolDomains",
    SchoolDomain.parse,
    [],
  );
  if (!directSchoolDomains.ok) return directSchoolDomains;

  const defaultOwn: readonly MailAddress[] =
    provider.value.kind === "gog" ? [provider.value.account] : [];
  const ownAddresses = parseOptionalArrayOf(
    readRuleRecord(raw, "ownAddresses"),
    "ownAddresses",
    MailAddress.parse,
    defaultOwn,
  );
  if (!ownAddresses.ok) return ownAddresses;

  const excludeSenderAddresses = parseOptionalArrayOf(
    readRuleRecord(raw, "excludeSenderAddresses"),
    "excludeSenderAddresses",
    MailAddress.parse,
    [],
  );
  if (!excludeSenderAddresses.ok) return excludeSenderAddresses;

  return succeed({
    provider: provider.value,
    compassSchoolIds: [firstSchool, ...otherSchools],
    directSchoolDomains: directSchoolDomains.value,
    ownAddresses: ownAddresses.value,
    excludeSenderAddresses: excludeSenderAddresses.value,
  });
}
