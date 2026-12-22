import type { MailMessage } from "./attachment.ts";
import type { MailAddress, MailConfig, SchoolDomain } from "./rules.ts";

const compassSigningDomain = "compass.email";

export function readHeader(
  headers: readonly { readonly name: string; readonly value: string }[],
  targetName: string,
): string | null {
  const lower = targetName.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === lower) {
      return header.value;
    }
  }
  return null;
}

export function readSenderDomain(senderAddress: MailAddress): string {
  return senderAddress.value.split("@")[1] ?? "";
}

function isSameOrSubdomain(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.endsWith(`.${parent}`);
}

function stripRfc8601Comments(input: string): string {
  let result = "";
  let depth = 0;
  let escaped = false;
  for (const character of input) {
    if (depth > 0) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "(") {
        depth += 1;
      } else if (character === ")") {
        depth -= 1;
        if (depth === 0) result += " ";
      }
      continue;
    }
    if (character === "(") {
      depth = 1;
      continue;
    }
    result += character;
  }
  return result;
}

function extractSigningDomain(token: string): string | null {
  if (token.startsWith("header.d=")) {
    const domain = token.slice("header.d=".length);
    return domain.length > 0 ? domain : null;
  }
  if (token.startsWith("d=")) {
    const domain = token.slice("d=".length);
    return domain.length > 0 ? domain : null;
  }
  if (!token.startsWith("header.i=")) return null;
  const identity = token.slice("header.i=".length);
  const atIndex = identity.indexOf("@");
  if (atIndex < 0 || identity.indexOf("@", atIndex + 1) !== -1) return null;
  const domain = identity.slice(atIndex + 1);
  return domain.length > 0 ? domain : null;
}

function segmentPassesForDomain(
  segment: string,
  matchesSigningDomain: (signingDomain: string) => boolean,
): boolean {
  const trimmed = segment.trim();
  if (trimmed !== "dkim=pass" && !trimmed.startsWith("dkim=pass ")) {
    return false;
  }
  const tokens = trimmed.split(" ");
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    const signingDomain = extractSigningDomain(token);
    if (signingDomain !== null && matchesSigningDomain(signingDomain)) {
      return true;
    }
  }
  return false;
}

function checkAuthHeaderPass(
  headerValue: string,
  requireGmailAuthServer: boolean,
  matchesSigningDomain: (signingDomain: string) => boolean,
): boolean {
  const withoutComments = stripRfc8601Comments(headerValue);
  const normalized = withoutComments.replace(/\s+/g, " ").trim().toLowerCase();
  if (
    requireGmailAuthServer &&
    !normalized.startsWith("mx.google.com;") &&
    !normalized.startsWith("mx.google.com ")
  ) {
    return false;
  }
  return normalized
    .split(";")
    .some((segment) => segmentPassesForDomain(segment, matchesSigningDomain));
}

function verifySenderAuth(options: {
  readonly message: MailMessage;
  readonly policy: MailConfig["provider"]["dkimPolicy"];
  readonly missingHeader: "allow" | "refuse";
  readonly matchesSigningDomain: (signingDomain: string) => boolean;
}): boolean {
  const topmost = readHeader(options.message.headers, "authentication-results");
  if (options.policy === "require-gmail-topmost") {
    return (
      topmost !== null &&
      checkAuthHeaderPass(topmost, true, options.matchesSigningDomain)
    );
  }
  if (topmost === null) return options.missingHeader === "allow";
  return checkAuthHeaderPass(topmost, false, options.matchesSigningDomain);
}

export function verifyCompassSender(
  message: MailMessage,
  policy: MailConfig["provider"]["dkimPolicy"],
): boolean {
  return verifySenderAuth({
    message,
    policy,
    missingHeader: "allow",
    matchesSigningDomain: (signingDomain) =>
      signingDomain === compassSigningDomain,
  });
}

export function matchDirectDomains(
  senderAddress: MailAddress,
  domains: readonly SchoolDomain[],
): readonly SchoolDomain[] {
  const senderDomain = readSenderDomain(senderAddress);
  return domains.filter((domain) =>
    isSameOrSubdomain(senderDomain, domain.value),
  );
}

export function verifyDirectSender(
  message: MailMessage,
  policy: MailConfig["provider"]["dkimPolicy"],
  senderAddress: MailAddress,
  matchedDomains: readonly SchoolDomain[],
): boolean {
  const senderDomain = readSenderDomain(senderAddress);
  return verifySenderAuth({
    message,
    policy,
    missingHeader: "refuse",
    matchesSigningDomain: (signingDomain) =>
      isSameOrSubdomain(senderDomain, signingDomain) &&
      matchedDomains.some((configured) =>
        isSameOrSubdomain(signingDomain, configured.value),
      ),
  });
}

function foldConfusables(domain: string): string {
  return domain
    .toLowerCase()
    .replaceAll("rn", "m")
    .replaceAll("1", "l")
    .replaceAll("0", "o");
}

function buildDistanceGrid(leftLen: number, rightLen: number): number[][] {
  const matrix: number[][] = Array.from({ length: leftLen + 1 }, () =>
    new Array<number>(rightLen + 1).fill(0),
  );
  for (let i = 0; i <= leftLen; i += 1) {
    const row = matrix[i];
    if (row !== undefined) row[0] = i;
  }
  const firstRow = matrix[0];
  if (firstRow !== undefined) {
    for (let j = 0; j <= rightLen; j += 1) {
      firstRow[j] = j;
    }
  }
  return matrix;
}

function computeEditCell(
  matrix: readonly (readonly number[])[],
  left: string,
  right: string,
  i: number,
  j: number,
): number {
  const cost = left[i - 1] === right[j - 1] ? 0 : 1;
  const deletion = (matrix[i - 1]?.[j] ?? 0) + 1;
  const insertion = (matrix[i]?.[j - 1] ?? 0) + 1;
  const substitution = (matrix[i - 1]?.[j - 1] ?? 0) + cost;
  let best = Math.min(deletion, insertion, substitution);
  const canTranspose =
    i > 1 &&
    j > 1 &&
    left[i - 1] === right[j - 2] &&
    left[i - 2] === right[j - 1];
  if (canTranspose) {
    const transposition = (matrix[i - 2]?.[j - 2] ?? 0) + 1;
    best = Math.min(best, transposition);
  }
  return best;
}

function editDistance(left: string, right: string): number {
  const leftLen = left.length;
  const rightLen = right.length;
  if (Math.abs(leftLen - rightLen) > 2) return Math.abs(leftLen - rightLen);
  const matrix = buildDistanceGrid(leftLen, rightLen);
  for (let i = 1; i <= leftLen; i += 1) {
    const row = matrix[i];
    if (row === undefined) continue;
    for (let j = 1; j <= rightLen; j += 1) {
      row[j] = computeEditCell(matrix, left, right, i, j);
    }
  }
  return matrix[leftLen]?.[rightLen] ?? Math.max(leftLen, rightLen);
}

function isLookAlikeDomain(
  candidateDomain: string,
  configuredDomain: string,
): boolean {
  if (isSameOrSubdomain(candidateDomain, configuredDomain)) return false;
  const configuredLabels = configuredDomain.split(".");
  const candidateLabels = candidateDomain.split(".");
  const alignedCandidate =
    candidateLabels.length > configuredLabels.length
      ? candidateLabels.slice(-configuredLabels.length).join(".")
      : candidateDomain;
  const foldedCandidate = foldConfusables(alignedCandidate);
  const foldedConfigured = foldConfusables(configuredDomain);
  if (foldedCandidate === foldedConfigured) return true;
  if (
    foldedCandidate.replaceAll("-", "") === foldedConfigured.replaceAll("-", "")
  ) {
    return true;
  }
  const hyphenatedConfigured = foldedConfigured.replaceAll(".", "-");
  if (
    foldConfusables(candidateDomain)
      .split(".")
      .some((label) => label === hyphenatedConfigured)
  ) {
    return true;
  }
  const maxDistance = foldedConfigured.length <= 6 ? 1 : 2;
  return editDistance(foldedCandidate, foldedConfigured) <= maxDistance;
}

export function matchLookAlikeDomain(
  senderAddress: MailAddress,
  domains: readonly SchoolDomain[],
): SchoolDomain | null {
  const senderDomain = readSenderDomain(senderAddress);
  if (senderDomain.length === 0) return null;
  for (const domain of domains) {
    if (isLookAlikeDomain(senderDomain, domain.value)) {
      return domain;
    }
  }
  return null;
}

export function buildLookAlikeRepairAction(senderDomain: string): string {
  return `Add "${senderDomain}" to directSchoolDomains in your private mail.json config if this is a real sender.`;
}
