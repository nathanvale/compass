import { createHash } from "node:crypto";
import { buildFeedLocator } from "../feed/rules.ts";
import type { MailAttachmentTarget, MailMessage } from "./attachment.ts";
import type {
  MailConfig,
  MailMessageId,
  SchoolId,
  SourceMessageId,
} from "./rules.ts";
import { MailAddress, PortalStubId } from "./rules.ts";
import {
  buildDeadLetterKey,
  buildMailLocator,
  redactedMailText,
} from "./locator/rules.ts";
import {
  buildLookAlikeRepairAction,
  matchDirectDomains,
  matchLookAlikeDomain,
  readHeader,
  readSenderDomain,
  verifyCompassSender,
  verifyDirectSender,
} from "./policy-sender.ts";
import type { PortalDownloadStubInput } from "./policy-text.ts";
import {
  readFeedItemId,
  readMailAddresses,
  readMailBodyText,
  readPortalDownloads,
} from "./policy-text.ts";
import type { FeedItemId } from "../portal/rules.ts";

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

export type MailDropCode =
  | "EXCLUDED_LABEL"
  | "INVALID_FROM_ADDRESS"
  | "OWN_ADDRESS"
  | "EXCLUDED_SENDER"
  | "UNLISTED_SCHOOL_ID"
  | "KNOWN_PLATFORM_SUBJECT"
  | "LOOKALIKE_SENDER"
  | "OUT_OF_SCOPE_SENDER";

export type LookAlikeSender = {
  readonly senderDomain: string;
  readonly resembledDomain: string;
  readonly messageRef: string;
  readonly repairAction: string;
};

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
      readonly code: Exclude<MailDropCode, "LOOKALIKE_SENDER">;
      readonly reason: string;
    }
  | {
      readonly kind: "drop";
      readonly code: "LOOKALIKE_SENDER";
      readonly reason: string;
      readonly lookAlike: LookAlikeSender;
    }
  | {
      readonly kind: "dead-letter";
      readonly code:
        | "MISSING_MESSAGE_ID"
        | "MISSING_SCHOOL_ID"
        | "MISSING_NEWS_ITEM_ID"
        | "UNKNOWN_COMPASS_ALERT"
        | "DKIM_FAILED"
        | "DIRECT_SENDER_UNAUTHENTICATED";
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

function buildLookAlikeMessageRef(message: MailMessage): string {
  if (message.mailMessageId !== null) {
    return buildMailLocator(message.mailMessageId);
  }
  const digest = createHash("sha256")
    .update(message.sourceMessageId.value, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `${message.originKind}:sha256:${digest}`;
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

function applyCompassRelayPolicy(
  message: MailMessage,
  mailConfig: MailConfig,
  sender: ParsedSender,
): MailPolicyOutcome {
  if (!verifyCompassSender(message, mailConfig.provider.dkimPolicy)) {
    return makeDeadLetter(
      message,
      "DKIM_FAILED",
      "Compass relay message failed topmost Authentication-Results DKIM verification for d=compass.email.",
    );
  }
  const rawSchoolId = readHeader(message.headers, "x-compassschoolid")?.trim();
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
      code: "UNLISTED_SCHOOL_ID",
      reason: `X-CompassSchoolId "${rawSchoolId}" is not in configured compassSchoolIds.`,
    };
  }
  const cleanedSubject = redactedMailText(message.subject).trim();
  if (sender.displayName.toLowerCase() === "compass") {
    if (knownPlatformSubjects.some((pattern) => pattern.test(cleanedSubject))) {
      return {
        kind: "drop",
        code: "KNOWN_PLATFORM_SUBJECT",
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
        code: "EXCLUDED_LABEL",
        reason: `Message carries excluded label "${label}".`,
      };
    }
  }
  const sender = parseSender(message.from);
  if (sender === null) {
    return {
      kind: "drop",
      code: "INVALID_FROM_ADDRESS",
      reason: "Message From header does not contain a valid Mail address.",
    };
  }
  if (
    mailConfig.ownAddresses.some((own) => own.value === sender.address.value)
  ) {
    return {
      kind: "drop",
      code: "OWN_ADDRESS",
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
      code: "EXCLUDED_SENDER",
      reason: "Sender matches configured excludeSenderAddresses.",
    };
  }
  if (sender.address.value === compassRelayAddress) {
    return applyCompassRelayPolicy(message, mailConfig, sender);
  }
  const matchedDirectDomains = matchDirectDomains(
    sender.address,
    mailConfig.directSchoolDomains,
  );
  if (matchedDirectDomains.length > 0) {
    if (
      !verifyDirectSender(
        message,
        mailConfig.provider.dkimPolicy,
        sender.address,
        matchedDirectDomains,
      )
    ) {
      return makeDeadLetter(
        message,
        "DIRECT_SENDER_UNAUTHENTICATED",
        `Direct sender "${sender.address.value}" failed topmost Authentication-Results DKIM verification.`,
      );
    }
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
  const resembledDomain = matchLookAlikeDomain(
    sender.address,
    mailConfig.directSchoolDomains,
  );
  if (resembledDomain !== null) {
    const senderDomain = readSenderDomain(sender.address);
    return {
      kind: "drop",
      code: "LOOKALIKE_SENDER",
      reason: `Sender domain "${senderDomain}" resembles configured direct domain "${resembledDomain.value}".`,
      lookAlike: {
        senderDomain,
        resembledDomain: resembledDomain.value,
        messageRef: buildLookAlikeMessageRef(message),
        repairAction: buildLookAlikeRepairAction(senderDomain),
      },
    };
  }
  return {
    kind: "drop",
    code: "OUT_OF_SCOPE_SENDER",
    reason:
      "Sender is outside configured Compass relay and direct school scopes.",
  };
}
