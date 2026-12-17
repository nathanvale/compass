import { createHash } from "node:crypto";
import type {
  ByteLimit,
  EpochMs,
  MailAttachmentKey,
  MailMessageId,
  SourceMessageId,
} from "./mail-config.ts";
import { ContentFingerprint } from "./mail-config.ts";
import type { RuleCheck } from "./rules.ts";

export type MailAttachmentTarget = {
  readonly sourceMessageId: SourceMessageId;
  readonly key: MailAttachmentKey;
  readonly attachmentId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
};

export type MailMessage = {
  readonly originKind: "gog" | "eml-folder";
  readonly sourceMessageId: SourceMessageId;
  readonly mailMessageId: MailMessageId | null;
  readonly internalDateMs: EpochMs;
  readonly occurred: string;
  readonly from: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly bodyHtml: string;
  readonly headers: readonly {
    readonly name: string;
    readonly value: string;
  }[];
  readonly labels: readonly string[];
  readonly attachments: readonly MailAttachmentTarget[];
};

export type MailSource = {
  readonly checkHealth: (request: { readonly signal: AbortSignal }) => Promise<
    | {
        readonly ok: true;
        readonly providerKind: "gog" | "eml-folder";
        readonly detail: string;
      }
    | {
        readonly ok: false;
        readonly causeCode:
          | "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"
          | "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"
          | "TRANSIENT_COMPASS_MAIL_UNAVAILABLE";
        readonly reason: string;
      }
  >;
  readonly readWindow: (request: {
    readonly window: {
      readonly effectiveSinceMs: EpochMs;
      readonly untilMs: EpochMs;
    };
    readonly signal: AbortSignal;
  }) => Promise<
    | {
        readonly ok: true;
        readonly messages: readonly MailMessage[];
        readonly failures: readonly {
          readonly sourceMessageId: SourceMessageId;
          readonly reason: string;
          readonly code: string;
        }[];
      }
    | {
        readonly ok: false;
        readonly causeCode:
          | "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"
          | "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"
          | "TRANSIENT_COMPASS_MAIL_UNAVAILABLE"
          | "DOMAIN_COMPASS_WINDOW_TRUNCATED";
        readonly reason: string;
      }
  >;
  readonly downloadAttachment: (request: {
    readonly target: MailAttachmentTarget;
    readonly outputPath: string;
    readonly maxBytes: ByteLimit;
    readonly signal: AbortSignal;
  }) => Promise<
    | {
        readonly ok: true;
        readonly outputPath: string;
        readonly bytes: number;
        readonly fingerprint: ContentFingerprint;
      }
    | {
        readonly ok: false;
        readonly causeCode:
          | "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"
          | "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"
          | "TRANSIENT_COMPASS_MAIL_UNAVAILABLE";
        readonly reason: string;
        readonly perMessageNotFound?: boolean;
      }
  >;
};

export function checkMailAttachment(part: {
  readonly disposition: string | undefined;
  readonly contentId: string | undefined;
  readonly filename: string;
  readonly contentType: string;
  readonly inRelated: boolean;
}): boolean {
  const dispositionType = (part.disposition ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (dispositionType === "attachment") return true;
  if (dispositionType === "inline") return false;
  if (part.contentId !== undefined && part.contentId.trim().length > 0)
    return false;
  if (part.inRelated) return false;
  if (part.filename.trim().length === 0) return false;
  const mimeLower = part.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return !mimeLower.startsWith("image/");
}

export function readContentFingerprint(
  bytes: Buffer,
): RuleCheck<ContentFingerprint> {
  const hex = createHash("sha256").update(bytes).digest("hex");
  return ContentFingerprint.parse(hex);
}
