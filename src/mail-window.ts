import type {
  DeadLetterArchiveInput,
  PortalStubArchiveInput,
} from "./ingestion-archive.ts";
import type { MailMessage, MailMessageRefusal } from "./mail-attachment.ts";
import type { MailConfig } from "./mail-config.ts";
import { buildDeadLetterKey } from "./mail-locator.ts";
import type { MailPolicyOutcome } from "./mail-policy.ts";
import { applyMailPolicy } from "./mail-policy.ts";

export type MailWindowItem = Extract<
  MailPolicyOutcome,
  { readonly kind: "mail-item" }
>;

export type MailWindowPolicyResult = {
  readonly droppedCount: number;
  readonly candidateMailItems: readonly MailWindowItem[];
  readonly portalStubs: readonly PortalStubArchiveInput[];
  readonly deadLetters: DeadLetterArchiveInput[];
  readonly resolvedKeys: string[];
  readonly estimatedBatchCount: number;
};

export function applyMailWindowPolicy(input: {
  readonly messages: readonly MailMessage[];
  readonly failures: readonly MailMessageRefusal[];
  readonly mailConfig: MailConfig;
  readonly fallbackOccurred: string;
  readonly maxAttachmentBytes: number;
}): MailWindowPolicyResult {
  let droppedCount = 0;
  const candidateMailItems: MailWindowItem[] = [];
  const portalStubs: PortalStubArchiveInput[] = [];
  const deadLetters: DeadLetterArchiveInput[] = [];
  const resolvedKeys: string[] = [];

  for (const failure of input.failures) {
    deadLetters.push({
      key: buildDeadLetterKey(
        input.mailConfig.provider.kind,
        failure.sourceMessageId.value,
        null,
      ),
      code: failure.code,
      reason: failure.reason,
      sourceMessageId: failure.sourceMessageId,
      mailMessageId: null,
      from: "",
      subject: "",
      occurred: input.fallbackOccurred,
    });
  }

  for (const message of input.messages) {
    const decision: MailPolicyOutcome = applyMailPolicy({
      message,
      mailConfig: input.mailConfig,
    });
    switch (decision.kind) {
      case "drop":
        droppedCount += 1;
        break;
      case "dead-letter":
        deadLetters.push({
          key: decision.deadLetterKey,
          code: decision.code,
          reason: decision.reason,
          sourceMessageId: decision.sourceMessageId,
          mailMessageId: decision.mailMessageId,
          from: decision.from,
          subject: decision.subject,
          occurred: decision.occurred,
        });
        break;
      case "portal-stub":
        portalStubs.push({
          stubId: decision.stubId,
          kind: "news-stub",
          feedItemId: decision.feedItemId,
          feedLocator: decision.feedLocator,
          title: decision.title,
          occurred: decision.occurred,
          mailMessageId: decision.mailMessageId,
          schoolId: decision.schoolId,
        });
        resolvedKeys.push(
          decision.mailMessageId.value,
          buildDeadLetterKey(
            decision.originKind,
            decision.sourceMessageId.value,
            null,
          ),
        );
        break;
      case "mail-item": {
        const oversized = decision.attachments.find(
          (att) => att.sizeBytes > input.maxAttachmentBytes,
        );
        if (oversized !== undefined) {
          deadLetters.push({
            key: decision.mailMessageId.value,
            code: "ATTACHMENT_TOO_LARGE",
            reason: `Attachment "${oversized.filename}" (${String(oversized.sizeBytes)} bytes) exceeds the 50 MiB pre-flight cap.`,
            sourceMessageId: message.sourceMessageId,
            mailMessageId: decision.mailMessageId,
            from: decision.from.value,
            subject: decision.subject,
            occurred: decision.occurred,
          });
          break;
        }
        candidateMailItems.push(decision);
        break;
      }
      default: {
        const unhandled: never = decision;
        return unhandled;
      }
    }
  }

  const estimatedBatchCount = candidateMailItems.reduce(
    (sum, item) => sum + 1 + item.attachments.length,
    0,
  );
  return {
    droppedCount,
    candidateMailItems,
    portalStubs,
    deadLetters,
    resolvedKeys,
    estimatedBatchCount,
  };
}
