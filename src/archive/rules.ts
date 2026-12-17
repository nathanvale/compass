import type {
  MailMessageId,
  PortalStubId,
  SchoolId,
  SourceMessageId,
} from "../mail/rules.ts";
import type { FeedItemId } from "../portal/rules.ts";

export type PortalStubArchiveInput =
  | {
      readonly stubId: PortalStubId;
      readonly kind: "news-stub";
      readonly feedItemId: FeedItemId;
      readonly feedLocator: string;
      readonly title: string;
      readonly occurred: string;
      readonly mailMessageId: MailMessageId;
      readonly schoolId: SchoolId;
    }
  | {
      readonly stubId: PortalStubId;
      readonly kind: "portal-download";
      readonly downloadUuid: string;
      readonly name: string;
      readonly parentMailLocator: string;
      readonly occurred: string;
      readonly mailMessageId: MailMessageId;
    };

export type DeadLetterArchiveInput = {
  readonly key: string;
  readonly code: string;
  readonly reason: string;
  readonly sourceMessageId: SourceMessageId;
  readonly mailMessageId: MailMessageId | null;
  readonly from: string;
  readonly subject: string;
  readonly occurred: string;
};
