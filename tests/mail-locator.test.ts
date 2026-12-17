import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { opaqueCode } from "agent-wiki-core/ingestion";
import {
  ExportWindow,
  buildAttachmentLocator,
  buildFeedLocator,
  parseExportSubject,
} from "../src/feed/rules.ts";
import { MailMessageId } from "../src/mail/rules.ts";
import {
  buildDeadLetterKey,
  buildMailAttachmentLocator,
  buildMailExportBatch,
  buildMailLocator,
} from "../src/mail/locator/rules.ts";
import { AttachmentId, FeedItemId } from "../src/portal/rules.ts";

function mustParse<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: string },
): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

function computeIndependentOpaqueLocator(
  prefix: string,
  domainInput: string,
): string {
  const digest = createHash("sha256").update(domainInput, "utf8").digest();
  const encoded = opaqueCode(digest);
  if (!encoded.ok) throw new Error(encoded.reason);
  return `${prefix}.${encoded.code}`;
}

describe("canonical Mail and Feed locators (independent crypto oracle)", () => {
  test("matches hand-computed node:crypto SHA-256 + opaqueCode golden locators", () => {
    const messageId = mustParse(
      MailMessageId.parse("<golden-001@me1-mail01.in.jdlf.com.au>"),
    );
    const expectedMailLocator = computeIndependentOpaqueLocator(
      "compass:mail/v1",
      `compass:mail:v1\0${messageId.value}`,
    );
    const actualMailLocator = buildMailLocator(messageId);
    expect(actualMailLocator).toBe(expectedMailLocator);

    const mimeKey = { kind: "mime", partId: "2.1" } as const;
    const expectedMimeLocator = computeIndependentOpaqueLocator(
      "compass:mail/attachment/v1",
      `compass:mail/attachment:v1\0${messageId.value}\0mime:2.1`,
    );
    expect(buildMailAttachmentLocator(messageId, mimeKey)).toBe(
      expectedMimeLocator,
    );

    const batch = buildMailExportBatch({
      items: [
        {
          mailMessageId: messageId,
          occurred: "2025-12-10T00:00:00Z",
          attachmentKeys: [mimeKey],
        },
      ],
      window: mustParse(
        ExportWindow.parse({
          since: "2025-12-08T00:00:00Z",
          until: "2025-12-16T00:00:00Z",
        }),
      ),
      subject: mustParse(parseExportSubject({ record: "school-compass" })),
    });
    expect(batch.ok, JSON.stringify(batch)).toBe(true);
    if (batch.ok) {
      expect(batch.value.items[0]?.id).toBe(
        `mail-${expectedMailLocator.slice("compass:mail/v1.".length)}`,
      );
      expect(batch.value.items[1]?.id).toBe(
        `mail-attachment-${expectedMimeLocator.slice("compass:mail/attachment/v1.".length)}`,
      );
    }

    const downloadUuid = "550E8400-E29B-41D4-A716-446655440000";
    const downloadKey = {
      kind: "portal-download",
      downloadUuid,
    } as const;
    const expectedDownloadLocator = computeIndependentOpaqueLocator(
      "compass:mail/attachment/v1",
      `compass:mail/attachment:v1\0${messageId.value}\0download:${downloadUuid.toLowerCase()}`,
    );
    expect(buildMailAttachmentLocator(messageId, downloadKey)).toBe(
      expectedDownloadLocator,
    );

    const feedId = mustParse(FeedItemId.parse(12345));
    const attachmentId = mustParse(AttachmentId.parse(67890));
    expect(buildFeedLocator(feedId)).toMatch(/^compass:feed\/v1\.b[a-z2-7]+$/);
    expect(buildAttachmentLocator(attachmentId)).toMatch(
      /^compass:attachment\/v1\.b[a-z2-7]+$/,
    );
  });

  test("rejects fallback-prefixed Message-IDs so they cannot collide with fallback dead-letter keys", () => {
    expect(MailMessageId.parse("gog:42").ok).toBe(false);
    expect(MailMessageId.parse("eml-folder:42").ok).toBe(false);
    const fallbackKey = buildDeadLetterKey("gog", "42", null);
    expect(fallbackKey).toBe("gog:42");
    const validId = mustParse(MailMessageId.parse("<42@compass.email>"));
    expect(buildDeadLetterKey("gog", "42", validId)).toBe("<42@compass.email>");
    expect(buildDeadLetterKey("gog", "42", validId)).not.toBe(fallbackKey);
  });
});
