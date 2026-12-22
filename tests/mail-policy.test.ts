import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildFeedLocator } from "../src/feed/rules.ts";
import type { MailMessage } from "../src/mail/attachment.ts";
import type { MailConfig } from "../src/mail/rules.ts";
import {
  EpochMs,
  MailMessageId,
  SourceMessageId,
  readMailConfig,
} from "../src/mail/rules.ts";
import { applyMailPolicy } from "../src/mail/policy.ts";
import { FeedItemId } from "../src/portal/rules.ts";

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
  readonly compassSchoolIds?: readonly string[];
  readonly directSchoolDomains?: readonly string[];
  readonly ownAddresses?: readonly string[];
  readonly excludeSenderAddresses?: readonly string[];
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
      compassSchoolIds: overrides?.compassSchoolIds ?? ["school-a.vic.edu.au"],
      directSchoolDomains: overrides?.directSchoolDomains ?? [
        "school-a.vic.edu.au",
      ],
      ownAddresses: overrides?.ownAddresses ?? ["parent@example.com"],
      excludeSenderAddresses: overrides?.excludeSenderAddresses ?? [
        "finance@school-a.vic.edu.au",
      ],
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
        value:
          "mx.google.com; dkim=pass header.i=@compass.email header.s=d1-mail01 header.d=compass.email; spf=pass",
      },
      { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
    ],
    labels: ["INBOX"],
    attachments: [],
    ...overrides,
  };
}

describe("applyMailPolicy functional core (AC-05)", () => {
  test("exports configured School A Compass notice and drops unlisted School B (positive & negative control)", () => {
    const mailConfig = buildConfig({
      compassSchoolIds: ["school-a.vic.edu.au"],
    });
    const schoolA = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=compass.email",
          },
          { name: "X-CompassSchoolId", value: "SCHOOL-A.VIC.EDU.AU" },
        ],
      }),
      mailConfig,
    });
    expect(schoolA.kind, JSON.stringify(schoolA)).toBe("mail-item");
    if (schoolA.kind === "mail-item") {
      expect(schoolA.schoolId?.value).toBe("school-a.vic.edu.au");
      expect(schoolA.bodyText).toContain("Please bring a hat");
    }

    const schoolB = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=compass.email",
          },
          { name: "X-CompassSchoolId", value: "school-b.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(schoolB.kind, JSON.stringify(schoolB)).toBe("drop");
  });

  test("routes missing X-CompassSchoolId on Compass relay mail to dead-letter", () => {
    const mailConfig = buildConfig();
    const outcome = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=compass.email",
          },
        ],
      }),
      mailConfig,
    });
    expect(outcome.kind, JSON.stringify(outcome)).toBe("dead-letter");
    if (outcome.kind === "dead-letter") {
      expect(outcome.code, JSON.stringify(outcome)).toBe("MISSING_SCHOOL_ID");
    }
  });

  test("drops known Compass platform noise subjects and dead-letters unknown Compass display alerts", () => {
    const mailConfig = buildConfig();
    const knownSubjects = [
      "New Login Alert",
      "Compass Password Recovery",
      "Compass Authentication",
      "Welcome to Example School Compass Platform",
    ];
    for (const subject of knownSubjects) {
      const outcome = applyMailPolicy({
        message: buildMessage({
          from: "Compass <compass@compass.email>",
          subject,
        }),
        mailConfig,
      });
      expect(outcome.kind, `subject=${subject}`).toBe("drop");
    }

    const unknownAlert = applyMailPolicy({
      message: buildMessage({
        from: "Compass <compass@compass.email>",
        subject: "Attendance Unexplained Absence Alert",
      }),
      mailConfig,
    });
    expect(unknownAlert.kind, JSON.stringify(unknownAlert)).toBe("dead-letter");
    if (unknownAlert.kind === "dead-letter") {
      expect(unknownAlert.code, JSON.stringify(unknownAlert)).toBe(
        "UNKNOWN_COMPASS_ALERT",
      );
    }
  });

  test("drops SENT, SPAM, TRASH labels, ownAddresses (with positive control), and excludeSenderAddresses", () => {
    const mailConfig = buildConfig({
      ownAddresses: ["parent@school-a.vic.edu.au"],
      excludeSenderAddresses: ["finance@school-a.vic.edu.au"],
      directSchoolDomains: ["school-a.vic.edu.au"],
    });
    expect(
      applyMailPolicy({
        message: buildMessage({ labels: ["SENT"] }),
        mailConfig,
      }).kind,
    ).toBe("drop");
    expect(
      applyMailPolicy({
        message: buildMessage({ labels: ["SPAM"] }),
        mailConfig,
      }).kind,
    ).toBe("drop");
    expect(
      applyMailPolicy({
        message: buildMessage({ labels: ["TRASH"] }),
        mailConfig,
      }).kind,
    ).toBe("drop");

    const ownMessage = buildMessage({
      from: "Parent <parent@school-a.vic.edu.au>",
      headers: [
        {
          name: "Authentication-Results",
          value: "mx.google.com; dkim=pass header.d=school-a.vic.edu.au",
        },
      ],
      bodyText: "Direct school message from own address.",
    });
    const ownControl = applyMailPolicy({
      message: ownMessage,
      mailConfig: buildConfig({
        ownAddresses: [],
        directSchoolDomains: ["school-a.vic.edu.au"],
      }),
    });
    expect(ownControl.kind, JSON.stringify(ownControl)).toBe("mail-item");

    const ownDropped = applyMailPolicy({
      message: ownMessage,
      mailConfig,
    });
    expect(ownDropped.kind, JSON.stringify(ownDropped)).toBe("drop");
    if (ownDropped.kind === "drop") {
      expect(ownDropped.reason).toContain("ownAddresses");
    }

    const excludedDropped = applyMailPolicy({
      message: buildMessage({
        from: "Finance <finance@school-a.vic.edu.au>",
      }),
      mailConfig,
    });
    expect(excludedDropped.kind, JSON.stringify(excludedDropped)).toBe("drop");
    if (excludedDropped.kind === "drop") {
      expect(excludedDropped.reason).toContain("excludeSenderAddresses");
    }
  });

  test("enforces topmost Gmail Authentication-Results DKIM on gog and rejects spoofed lower header", () => {
    const mailConfig = buildConfig({
      providerKind: "gog",
      dkimPolicy: "require-gmail-topmost",
    });
    const spoofed = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=fail header.d=compass.email",
          },
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=compass.email",
          },
          { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(spoofed.kind, JSON.stringify(spoofed)).toBe("dead-letter");
    if (spoofed.kind === "dead-letter") {
      expect(spoofed.code, JSON.stringify(spoofed)).toBe("DKIM_FAILED");
    }

    const nonGmailTopmost = applyMailPolicy({
      message: buildMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "spoofed.relay.invalid; dkim=pass header.d=compass.email",
          },
          { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
        ],
      }),
      mailConfig,
    });
    expect(nonGmailTopmost.kind, JSON.stringify(nonGmailTopmost)).toBe(
      "dead-letter",
    );
    if (nonGmailTopmost.kind === "dead-letter") {
      expect(nonGmailTopmost.code, JSON.stringify(nonGmailTopmost)).toBe(
        "DKIM_FAILED",
      );
    }
  });

  test("allows offline eml-folder fixtures without Authentication-Results under if-present policy", () => {
    const mailConfig = buildConfig({
      providerKind: "eml-folder",
      dkimPolicy: "if-present",
    });
    const outcome = applyMailPolicy({
      message: buildMessage({
        originKind: "eml-folder",
        labels: [],
        headers: [{ name: "X-CompassSchoolId", value: "school-a.vic.edu.au" }],
      }),
      mailConfig,
    });
    expect(outcome.kind, JSON.stringify(outcome)).toBe("mail-item");
  });

  test("dead-letters Barracuda dkim=permerror and third-party Mailchimp header.d on direct school domains", () => {
    const mailConfig = buildConfig({
      directSchoolDomains: ["school-a.vic.edu.au"],
    });
    const barracuda = applyMailPolicy({
      message: buildMessage({
        from: "Office <office@school-a.vic.edu.au>",
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; spf=pass; dkim=permerror (no key for signature) header.d=school-a.vic.edu.au; dmarc=pass",
          },
        ],
        bodyText: "Direct school notice body.",
      }),
      mailConfig,
    });
    expect(barracuda.kind, JSON.stringify(barracuda)).toBe("dead-letter");
    if (barracuda.kind === "dead-letter") {
      expect(barracuda.code, JSON.stringify(barracuda)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }

    const mailchimp = applyMailPolicy({
      message: buildMessage({
        from: "Principal <principal@news.school-a.vic.edu.au>",
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; spf=pass; dkim=pass header.d=mailchimpapp.net; dmarc=fail",
          },
        ],
        bodyText: "Weekly newsletter body.",
      }),
      mailConfig,
    });
    expect(mailchimp.kind, JSON.stringify(mailchimp)).toBe("dead-letter");
    if (mailchimp.kind === "dead-letter") {
      expect(mailchimp.code, JSON.stringify(mailchimp)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }
  });

  test("classifies hollow News: stub with valid newsItemId as portal-stub, strips accessToken/userId, and dead-letters missing newsItemId", () => {
    const mailConfig = buildConfig();
    const secretToken = "SECRET_TOKEN_ABC1234567890";
    const stub = applyMailPolicy({
      message: buildMessage({
        from: "Example School <compass@compass.email>",
        subject: "News: Swimming Carnival Reminder",
        bodyHtml: `<a href="https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=${secretToken}&amp;newsItemId=482&amp;schoolId=school-a.vic.edu.au&amp;userId=9988">View news item</a>`,
      }),
      mailConfig,
    });
    expect(stub.kind, JSON.stringify(stub)).toBe("portal-stub");
    if (stub.kind === "portal-stub") {
      expect(stub.feedItemId.value).toBe(482);
      expect(stub.feedLocator).toBe(
        buildFeedLocator(mustParse(FeedItemId.parse(482))),
      );
      expect(JSON.stringify(stub)).not.toContain(secretToken);
      expect(JSON.stringify(stub)).not.toContain("9988");
    }

    const missingId = applyMailPolicy({
      message: buildMessage({
        from: "Example School <compass@compass.email>",
        subject: "News: Broken Stub",
        bodyHtml: `<a href="https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=${secretToken}&amp;schoolId=school-a.vic.edu.au&amp;userId=9988">View news item</a>`,
      }),
      mailConfig,
    });
    expect(missingId.kind, JSON.stringify(missingId)).toBe("dead-letter");
    if (missingId.kind === "dead-letter") {
      expect(missingId.code, JSON.stringify(missingId)).toBe(
        "MISSING_NEWS_ITEM_ID",
      );
      expect(JSON.stringify(missingId)).not.toContain(secretToken);
    }
  });

  test("extracts EmailAttachmentHandler portal downloads and strips accessToken from staff notice body", () => {
    const mailConfig = buildConfig();
    const downloadUuid = "550E8400-E29B-41D4-A716-446655440000";
    const secretToken = "SECRET_STAFF_TOKEN_XYZ987";
    const outcome = applyMailPolicy({
      message: buildMessage({
        bodyHtml: `<p>See form: <a href="https://example-vic.compass.education/Services/FileDownload/EmailAttachmentHandler?file=${downloadUuid}&amp;fileName=Consent%20Form.pdf">Consent Form</a> and <a href="https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=${secretToken}&amp;userId=1234">ref</a></p>`,
      }),
      mailConfig,
    });
    expect(outcome.kind, JSON.stringify(outcome)).toBe("mail-item");
    if (outcome.kind === "mail-item") {
      expect(outcome.portalDownloads).toHaveLength(1);
      expect(outcome.portalDownloads[0]?.downloadUuid).toBe(
        downloadUuid.toLowerCase(),
      );
      expect(outcome.portalDownloads[0]?.name).toBe("Consent Form.pdf");
      expect(outcome.bodyText).not.toContain(secretToken);
      expect(outcome.bodyText).not.toContain("accessToken");
      expect(outcome.bodyText).not.toContain("userId=1234");
    }
  });

  test("routes in-scope message missing Message-ID to dead-letter with providerKind:sourceMessageId key", () => {
    const mailConfig = buildConfig();
    const outcome = applyMailPolicy({
      message: buildMessage({
        originKind: "gog",
        sourceMessageId: mustParse(SourceMessageId.parse("gmail-abc-99")),
        mailMessageId: null,
      }),
      mailConfig,
    });
    expect(outcome.kind, JSON.stringify(outcome)).toBe("dead-letter");
    if (outcome.kind === "dead-letter") {
      expect(outcome.code, JSON.stringify(outcome)).toBe("MISSING_MESSAGE_ID");
      expect(outcome.deadLetterKey).toBe("gog:gmail-abc-99");
    }
  });

  test("property-style class test: strips arbitrary accessToken and userId query secrets across generated URLs", () => {
    const mailConfig = buildConfig();
    const tokens = [
      "abc123XYZ789012345678901234",
      "tok_with-dash.and_under9999",
      "A0B1C2D3E4F5G6H7I8J9K0L1M2",
      "secretValue%2Bencoded%3D1",
    ];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index] ?? "fallback";
      const userId = String(1000 + index);
      const outcome = applyMailPolicy({
        message: buildMessage({
          bodyText: `Visit https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=${token}&schoolId=school-a.vic.edu.au&userId=${userId} for info.`,
          bodyHtml: "",
        }),
        mailConfig,
      });
      expect(outcome.kind).toBe("mail-item");
      if (outcome.kind === "mail-item") {
        expect(outcome.bodyText).not.toContain(token);
        expect(outcome.bodyText).not.toContain("accessToken");
        expect(outcome.bodyText).not.toContain(`userId=${userId}`);
      }
    }
  });
});
