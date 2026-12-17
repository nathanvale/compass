import { buildFeedLocator } from "./feed-export.ts";
import type { MailAttachmentTarget, MailMessage } from "./mail-attachment.ts";
import type {
  MailConfig,
  MailMessageId,
  SchoolId,
  SourceMessageId,
} from "./mail-config.ts";
import { MailAddress, PortalStubId } from "./mail-config.ts";
import { buildDeadLetterKey, buildMailLocator } from "./mail-locator.ts";
import type { PortalDownloadStubInput } from "./mail-policy-text.ts";
import {
  readFeedItemId,
  readMailAddresses,
  readMailBodyText,
  readPortalDownloads,
  redactedMailText,
} from "./mail-policy-text.ts";
import type { FeedItemId } from "./rules.ts";

export { redactedMailText };

const compassRelayAddress = "compass@compass.email";
const hollowStubMaxProseChars = 120;
const excludedLabels = new Set(["sent", "spam", "trash"]);
const knownPlatformSubjects: readonly RegExp[] = [
  /^new login alert$/i,
  /^compass password recovery$/i,
  /^compass authentication$/i,
  /^welcome to .+ compass platform$/i,
  /^(?:compass )?(?:email |account )?verification$/i,
  /^(?:compass )?password reset$/i,
];

export type MailPolicyOutcome =
  | {
      readonly kind: "mail-item";
      readonly originKind: MailMessage["originKind"];
      readonly sourceMessageId: SourceMessageId;
      readonly mailMessageId: MailMessageId;
      readonly locator: string;
      readonly occurred: string;
      readonly from: MailAddress;
      readonly subject: string;
      readonly bodyText: string;
      readonly attachments: readonly MailAttachmentTarget[];
      readonly portalDownloads: readonly PortalDownloadStubInput[];
      readonly schoolId: SchoolId | null;
    }
  | {
      readonly kind: "portal-stub";
      readonly originKind: MailMessage["originKind"];
      readonly sourceMessageId: SourceMessageId;
      readonly stubId: PortalStubId;
      readonly stubKind: "news-stub";
      readonly feedItemId: FeedItemId;
      readonly feedLocator: string;
      readonly title: string;
      readonly occurred: string;
      readonly mailMessageId: MailMessageId;
      readonly schoolId: SchoolId;
    }
  | {
      readonly kind: "drop";
      readonly reason: string;
    }
  | {
      readonly kind: "dead-letter";
      readonly code:
        | "MISSING_MESSAGE_ID"
        | "MISSING_SCHOOL_ID"
        | "MISSING_NEWS_ITEM_ID"
        | "UNKNOWN_COMPASS_ALERT"
        | "DKIM_FAILED";
      readonly reason: string;
      readonly deadLetterKey: string;
      readonly mailMessageId: MailMessageId | null;
      readonly sourceMessageId: SourceMessageId;
      readonly from: string;
      readonly subject: string;
      readonly occurred: string;
    };

type ParsedSender = {
  readonly displayName: string;
  readonly address: MailAddress;
};

function hasUnquotedAngleOrOpenQuote(display: string): boolean {
  let inQuote = false;
  let escaped = false;
  for (const character of display) {
    if (inQuote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inQuote = false;
      }
      continue;
    }
    if (character === '"') {
      inQuote = true;
      continue;
    }
    if (character === "<" || character === ">") {
      return true;
    }
  }
  return inQuote || escaped;
}

function parseSender(rawFrom: string): ParsedSender | null {
  const trimmed = rawFrom.trim();
  const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed);
  if (angleMatch !== null) {
    const rawDisplay = angleMatch[1] ?? "";
    if (hasUnquotedAngleOrOpenQuote(rawDisplay)) return null;
    const displayName = rawDisplay
      .trim()
      .replace(/^["']+|["']+$/g, "")
      .trim();
    const parsed = MailAddress.parse((angleMatch[2] ?? "").trim());
    return parsed.ok ? { displayName, address: parsed.value } : null;
  }
  const parsed = MailAddress.parse(trimmed);
  return parsed.ok ? { displayName: "", address: parsed.value } : null;
}

function findHeader(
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

function matchesCompassDkimToken(token: string): boolean {
  if (token === "header.d=compass.email" || token === "d=compass.email") {
    return true;
  }
  if (!token.startsWith("header.i=")) return false;
  const identity = token.slice("header.i=".length);
  const atIndex = identity.indexOf("@");
  return (
    atIndex >= 0 &&
    identity.slice(atIndex) === "@compass.email" &&
    identity.indexOf("@", atIndex + 1) === -1
  );
}

function checkCompassDkimPass(
  headerValue: string,
  requireGmailAuthServer: boolean,
): boolean {
  const withoutComments = stripRfc8601Comments(headerValue);
  const normalized = withoutComments.replace(/\s+/g, " ").trim().toLowerCase();
  if (requireGmailAuthServer) {
    if (
      !normalized.startsWith("mx.google.com;") &&
      !normalized.startsWith("mx.google.com ")
    ) {
      return false;
    }
  }
  const segments = normalized.split(";");
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (trimmed !== "dkim=pass" && !trimmed.startsWith("dkim=pass ")) continue;
    const tokens = trimmed.split(" ");
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token !== undefined && matchesCompassDkimToken(token)) {
        return true;
      }
    }
  }
  return false;
}

function verifyCompassDkim(
  message: MailMessage,
  policy: MailConfig["provider"]["dkimPolicy"],
): boolean {
  const topmost = findHeader(message.headers, "authentication-results");
  if (policy === "require-gmail-topmost") {
    return topmost !== null && checkCompassDkimPass(topmost, true);
  }
  if (topmost === null) return true;
  return checkCompassDkimPass(topmost, false);
}

function makeDeadLetter(
  message: MailMessage,
  code: Extract<MailPolicyOutcome, { readonly kind: "dead-letter" }>["code"],
  reason: string,
): MailPolicyOutcome {
  return {
    kind: "dead-letter",
    code,
    reason: redactedMailText(reason),
    deadLetterKey: buildDeadLetterKey(
      message.originKind,
      message.sourceMessageId.value,
      message.mailMessageId,
    ),
    mailMessageId: message.mailMessageId,
    sourceMessageId: message.sourceMessageId,
    from: redactedMailText(message.from),
    subject: redactedMailText(message.subject),
    occurred: message.occurred,
  };
}

function isHollowNewsStub(
  subject: string,
  bodyText: string,
  addresses: readonly string[],
): boolean {
  if (subject.trim().toLowerCase().startsWith("news:")) return true;
  const hasNewsLink = addresses.some(
    (entry) =>
      entry.toLowerCase().includes("accessnewsitem.aspx") &&
      entry.toLowerCase().includes("newsitemid="),
  );
  if (!hasNewsLink) return false;
  const proseWithoutUrls = bodyText
    .replace(/https?:\/\/[^\s"'<>]+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return proseWithoutUrls.length <= hollowStubMaxProseChars;
}

function matchDirectSchoolDomain(
  senderAddress: MailAddress,
  domains: readonly { readonly value: string }[],
): boolean {
  const senderDomain = senderAddress.value.split("@")[1] ?? "";
  return domains.some(
    (domain) =>
      senderDomain === domain.value ||
      senderDomain.endsWith(`.${domain.value}`),
  );
}

function applyCompassRelayPolicy(
  message: MailMessage,
  mailConfig: MailConfig,
  sender: ParsedSender,
): MailPolicyOutcome {
  if (!verifyCompassDkim(message, mailConfig.provider.dkimPolicy)) {
    return makeDeadLetter(
      message,
      "DKIM_FAILED",
      "Compass relay message failed topmost Authentication-Results DKIM verification for d=compass.email.",
    );
  }
  const rawSchoolId = findHeader(message.headers, "x-compassschoolid")?.trim();
  if (rawSchoolId === undefined || rawSchoolId.length === 0) {
    return makeDeadLetter(
      message,
      "MISSING_SCHOOL_ID",
      "Compass relay message is missing the required X-CompassSchoolId header.",
    );
  }
  const loweredSchoolId = rawSchoolId.toLowerCase();
  const matchedSchool = mailConfig.compassSchoolIds.find(
    (configured) => configured.value.toLowerCase() === loweredSchoolId,
  );
  if (matchedSchool === undefined) {
    return {
      kind: "drop",
      reason: `X-CompassSchoolId "${rawSchoolId}" is not in configured compassSchoolIds.`,
    };
  }
  const cleanedSubject = redactedMailText(message.subject).trim();
  if (sender.displayName.toLowerCase() === "compass") {
    if (knownPlatformSubjects.some((pattern) => pattern.test(cleanedSubject))) {
      return {
        kind: "drop",
        reason: "Known Compass platform security or onboarding message.",
      };
    }
    return makeDeadLetter(
      message,
      "UNKNOWN_COMPASS_ALERT",
      `Unrecognized Compass platform alert subject "${cleanedSubject}".`,
    );
  }
  if (message.mailMessageId === null) {
    return makeDeadLetter(
      message,
      "MISSING_MESSAGE_ID",
      "In-scope Compass message is missing a valid RFC 5322 Message-ID header.",
    );
  }
  const addresses = readMailAddresses(message);
  const bodyText = readMailBodyText(message);
  if (isHollowNewsStub(cleanedSubject, bodyText, addresses)) {
    const feedItemId = readFeedItemId(addresses);
    if (feedItemId === null) {
      return makeDeadLetter(
        message,
        "MISSING_NEWS_ITEM_ID",
        "Compass News stub is missing a valid positive integer newsItemId.",
      );
    }
    const stubIdCheck = PortalStubId.parse(`news-${String(feedItemId.value)}`);
    if (!stubIdCheck.ok) {
      return makeDeadLetter(
        message,
        "MISSING_NEWS_ITEM_ID",
        stubIdCheck.reason,
      );
    }
    return {
      kind: "portal-stub",
      originKind: message.originKind,
      sourceMessageId: message.sourceMessageId,
      stubId: stubIdCheck.value,
      stubKind: "news-stub",
      feedItemId,
      feedLocator: buildFeedLocator(feedItemId),
      title: cleanedSubject,
      occurred: message.occurred,
      mailMessageId: message.mailMessageId,
      schoolId: matchedSchool,
    };
  }
  const locator = buildMailLocator(message.mailMessageId);
  const portalDownloads = readPortalDownloads(
    addresses,
    locator,
    message.mailMessageId,
    message.occurred,
  );
  return {
    kind: "mail-item",
    originKind: message.originKind,
    sourceMessageId: message.sourceMessageId,
    mailMessageId: message.mailMessageId,
    locator,
    occurred: message.occurred,
    from: sender.address,
    subject: cleanedSubject,
    bodyText,
    attachments: message.attachments,
    portalDownloads,
    schoolId: matchedSchool,
  };
}

export function applyMailPolicy(input: {
  readonly message: MailMessage;
  readonly mailConfig: MailConfig;
}): MailPolicyOutcome {
  const { message, mailConfig } = input;
  for (const label of message.labels) {
    if (excludedLabels.has(label.trim().toLowerCase())) {
      return {
        kind: "drop",
        reason: `Message carries excluded label "${label}".`,
      };
    }
  }
  const sender = parseSender(message.from);
  if (sender === null) {
    return {
      kind: "drop",
      reason: "Message From header does not contain a valid Mail address.",
    };
  }
  if (
    mailConfig.ownAddresses.some((own) => own.value === sender.address.value)
  ) {
    return {
      kind: "drop",
      reason: "Sender matches configured ownAddresses.",
    };
  }
  if (
    mailConfig.excludeSenderAddresses.some(
      (excluded) => excluded.value === sender.address.value,
    )
  ) {
    return {
      kind: "drop",
      reason: "Sender matches configured excludeSenderAddresses.",
    };
  }
  if (sender.address.value === compassRelayAddress) {
    return applyCompassRelayPolicy(message, mailConfig, sender);
  }
  if (matchDirectSchoolDomain(sender.address, mailConfig.directSchoolDomains)) {
    if (message.mailMessageId === null) {
      return makeDeadLetter(
        message,
        "MISSING_MESSAGE_ID",
        "In-scope direct school message is missing a valid RFC 5322 Message-ID header.",
      );
    }
    return {
      kind: "mail-item",
      originKind: message.originKind,
      sourceMessageId: message.sourceMessageId,
      mailMessageId: message.mailMessageId,
      locator: buildMailLocator(message.mailMessageId),
      occurred: message.occurred,
      from: sender.address,
      subject: redactedMailText(message.subject).trim(),
      bodyText: readMailBodyText(message),
      attachments: message.attachments,
      portalDownloads: [],
      schoolId: null,
    };
  }
  return {
    kind: "drop",
    reason:
      "Sender is outside configured Compass relay and direct school scopes.",
  };
}
