import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MailMessage } from "../src/mail-attachment.ts";
import type { MailConfig } from "../src/mail-config.ts";
import {
  EpochMs,
  MailMessageId,
  SourceMessageId,
  readMailConfig,
} from "../src/mail-config.ts";
import { applyMailPolicy } from "../src/mail-policy.ts";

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
});
