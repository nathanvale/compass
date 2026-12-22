import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type {
  MailAttachmentTarget,
  MailMessage,
} from "../src/mail/attachment.ts";
import type { MailConfig } from "../src/mail/rules.ts";
import {
  EpochMs,
  MailMessageId,
  SourceMessageId,
  readMailConfig,
} from "../src/mail/rules.ts";
import { applyMailPolicy } from "../src/mail/policy.ts";
import { redactedMailText } from "../src/mail/locator/rules.ts";
import { applyMailWindowPolicy } from "../src/mail/window.ts";

function mustParse<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: string },
): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

function buildConfig(overrides?: {
  readonly providerKind?: "gog" | "eml-folder";
  readonly dkimPolicy?: "require-gmail-topmost" | "if-present";
}): MailConfig {
  const providerKind = overrides?.providerKind ?? "gog";
  const provider =
    providerKind === "gog"
      ? {
          kind: "gog",
          account: "parent@example.com",
          ...(overrides?.dkimPolicy === undefined
            ? {}
            : { dkimPolicy: overrides.dkimPolicy }),
        }
      : {
          kind: "eml-folder",
          folderPath: join(import.meta.dir, "fixtures"),
          ...(overrides?.dkimPolicy === undefined
            ? {}
            : { dkimPolicy: overrides.dkimPolicy }),
        };
  return mustParse(
    readMailConfig({
      provider,
      compassSchoolIds: ["school-a.vic.edu.au"],
      directSchoolDomains: ["school-a.vic.edu.au"],
    }),
  );
}

function buildMessage(overrides?: Partial<MailMessage>): MailMessage {
  return {
    originKind: "gog",
    sourceMessageId: mustParse(SourceMessageId.parse("msg-001")),
    mailMessageId: mustParse(
      MailMessageId.parse("<notice-001@me1-mail01.in.jdlf.com.au>"),
    ),
    internalDateMs: mustParse(EpochMs.parse(1_765_872_000_000)),
    occurred: "2025-12-16T08:00:00.000Z",
    from: "Jane Teacher <compass@compass.email>",
    subject: "Term 4 Excursion Update",
    bodyText: "",
    bodyHtml: "<p>Please bring a hat for the excursion.</p>",
    headers: [
      {
        name: "Authentication-Results",
        value: "mx.google.com; dkim=pass header.d=compass.email",
      },
      { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
    ],
    labels: ["INBOX"],
    attachments: [],
    ...overrides,
  };
}

describe("applyMailPolicy DKIM and stub classification rules", () => {
  test("accepts real Gmail header.i=@compass.email without header.d= and rejects spoofed RFC 8601 comments", () => {
    const mailConfig = buildConfig({
      providerKind: "gog",
      dkimPolicy: "require-gmail-topmost",
    });

    const realGmail = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; dkim=pass header.i=@compass.email header.s=d1-mail01 header.b=abc123xyz",
          },
          { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(realGmail.kind, JSON.stringify(realGmail)).toBe("mail-item");

    const spoofedComment = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; dkim=pass (evil header.d=compass.email ) header.d=attacker.invalid",
          },
          { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(spoofedComment.kind, JSON.stringify(spoofedComment)).toBe(
      "dead-letter",
    );
    if (spoofedComment.kind === "dead-letter") {
      expect(spoofedComment.code, JSON.stringify(spoofedComment)).toBe(
        "DKIM_FAILED",
      );
    }

    const nestedComment = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; dkim=pass (outer (inner) header.i=@compass.email) header.i=@attacker.invalid",
          },
          { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(nestedComment.kind, JSON.stringify(nestedComment)).toBe(
      "dead-letter",
    );

    const lookalikeDomain = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; dkim=pass header.i=@evilcompass.email header.s=s1",
          },
          { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(lookalikeDomain.kind, JSON.stringify(lookalikeDomain)).toBe(
      "dead-letter",
    );
  });

  test("dead-letters eml-folder if-present message when Authentication-Results is present and fails DKIM", () => {
    const mailConfig = buildConfig({
      providerKind: "eml-folder",
      dkimPolicy: "if-present",
    });
    const failed = applyMailPolicy({
      message: buildMessage({
        originKind: "eml-folder",
        labels: [],
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=fail header.d=compass.email",
          },
          { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(failed.kind, JSON.stringify(failed)).toBe("dead-letter");
    if (failed.kind === "dead-letter") {
      expect(failed.code, JSON.stringify(failed)).toBe("DKIM_FAILED");
    }
  });

  test("parses lowercase newsitemid= in hollow News stub and preserves full-body staff notice linking to AccessNewsItem.aspx", () => {
    const mailConfig = buildConfig();
    const lowerStub = applyMailPolicy({
      message: buildMessage({
        from: "Example School <compass@compass.email>",
        subject: "News: Lowercase Param",
        bodyHtml:
          '<a href="https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?newsitemid=482">View news item</a>',
      }),
      mailConfig,
    });
    expect(lowerStub.kind, JSON.stringify(lowerStub)).toBe("portal-stub");
    if (lowerStub.kind === "portal-stub") {
      expect(lowerStub.feedItemId.value).toBe(482);
    }

    const staffNotice = applyMailPolicy({
      message: buildMessage({
        from: "Jane Teacher <compass@compass.email>",
        subject: "Year 6 Camp Packing List",
        bodyText:
          "Dear parents, please pack waterproof jackets, hiking boots, a warm sleeping bag, and a refillable water bottle for next week's Year 6 camp departure at 7:30am sharp. Reference link: https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?newsItemId=482",
        bodyHtml: "",
      }),
      mailConfig,
    });
    expect(staffNotice.kind, JSON.stringify(staffNotice)).toBe("mail-item");
    if (staffNotice.kind === "mail-item") {
      expect(staffNotice.bodyText).toContain("waterproof jackets");
    }
  });

  test("decodes &amp; last and redacts double-escaped secret query parameters", () => {
    const mailConfig = buildConfig();
    const result = applyMailPolicy({
      message: buildMessage({
        bodyText: "",
        bodyHtml:
          '<p>Escaped &amp;lt;tag&amp;gt; and <a href="https://h/p?a=1&amp;amp;accessToken=SECRET_DOUBLE_ESCAPED&amp;amp;userId=99">link</a></p>',
      }),
      mailConfig,
    });
    expect(result.kind, JSON.stringify(result)).toBe("mail-item");
    if (result.kind === "mail-item") {
      expect(result.bodyText).toContain("&lt;tag&gt;");
      expect(result.bodyText).not.toContain("<tag>");
      expect(result.bodyText).not.toContain("SECRET_DOUBLE_ESCAPED");
    }
    const stripped = redactedMailText(
      "https://h/p?a=1&amp;amp;accessToken=SECRET_DOUBLE_ESCAPED",
    );
    expect(stripped).not.toContain("SECRET_DOUBLE_ESCAPED");
    expect(stripped).not.toContain("accessToken");
  });

  test("drops multi-mailbox From headers while accepting quoted display names with commas", () => {
    const mailConfig = buildConfig();
    const multiMailbox = applyMailPolicy({
      message: buildMessage({
        from: "Evil <evil@x.com>, Office <office@school-a.vic.edu.au>",
      }),
      mailConfig,
    });
    expect(multiMailbox.kind, JSON.stringify(multiMailbox)).toBe("drop");

    const directDkimHeaders = [
      {
        name: "Authentication-Results",
        value: "mx.google.com; dkim=pass header.d=school-a.vic.edu.au",
      },
    ];
    const quotedComma = applyMailPolicy({
      message: buildMessage({
        from: '"Doe, John" <office@school-a.vic.edu.au>',
        headers: directDkimHeaders,
      }),
      mailConfig,
    });
    expect(quotedComma.kind, JSON.stringify(quotedComma)).toBe("mail-item");
    if (quotedComma.kind === "mail-item") {
      expect(quotedComma.from.value).toBe("office@school-a.vic.edu.au");
    }

    const quotedAngles = applyMailPolicy({
      message: buildMessage({
        from: '"Office <School>" <office@school-a.vic.edu.au>',
        headers: directDkimHeaders,
      }),
      mailConfig,
    });
    expect(quotedAngles.kind, JSON.stringify(quotedAngles)).toBe("mail-item");
    if (quotedAngles.kind === "mail-item") {
      expect(quotedAngles.from.value).toBe("office@school-a.vic.edu.au");
    }

    const escapedQuotedAngles = applyMailPolicy({
      message: buildMessage({
        from: '"Office \\"<School>\\"" <office@school-a.vic.edu.au>',
        headers: directDkimHeaders,
      }),
      mailConfig,
    });
    expect(escapedQuotedAngles.kind, JSON.stringify(escapedQuotedAngles)).toBe(
      "mail-item",
    );
    if (escapedQuotedAngles.kind === "mail-item") {
      expect(escapedQuotedAngles.from.value).toBe("office@school-a.vic.edu.au");
    }

    const unclosedQuote = applyMailPolicy({
      message: buildMessage({
        from: '"Office <School> <office@school-a.vic.edu.au>',
      }),
      mailConfig,
    });
    expect(unclosedQuote.kind, JSON.stringify(unclosedQuote)).toBe("drop");

    const unclosedEscapedQuote = applyMailPolicy({
      message: buildMessage({
        from: '"Office <School>\\" <office@school-a.vic.edu.au>',
      }),
      mailConfig,
    });
    expect(
      unclosedEscapedQuote.kind,
      JSON.stringify(unclosedEscapedQuote),
    ).toBe("drop");
  });

  test("deduplicates estimatedBatchCount across duplicate source messages sharing one MailMessageId", () => {
    const mailConfig = buildConfig();
    const sharedMessageId = mustParse(
      MailMessageId.parse("<dup-window@me1-mail01.in.jdlf.com.au>"),
    );
    const sharedAttachment: MailAttachmentTarget = {
      sourceMessageId: mustParse(SourceMessageId.parse("src-1")),
      key: { kind: "mime", partId: "2" },
      payload: { kind: "remote", attachmentId: "att-1" },
      filename: "form.pdf",
      contentType: "application/pdf",
      sizeBytes: 128,
    };
    const msg1 = buildMessage({
      sourceMessageId: mustParse(SourceMessageId.parse("src-1")),
      mailMessageId: sharedMessageId,
      attachments: [sharedAttachment],
    });
    const msg2 = buildMessage({
      sourceMessageId: mustParse(SourceMessageId.parse("src-2")),
      mailMessageId: sharedMessageId,
      attachments: [
        {
          ...sharedAttachment,
          sourceMessageId: mustParse(SourceMessageId.parse("src-2")),
        },
      ],
    });
    const windowResult = applyMailWindowPolicy({
      messages: [msg1, msg2],
      failures: [],
      mailConfig,
      fallbackOccurred: "2025-12-16T00:00:00.000Z",
      maxAttachmentBytes: 50 * 1024 * 1024,
    });
    expect(windowResult.estimatedBatchCount).toBe(2);
  });
});
