import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MailMessage } from "../src/mail/attachment.ts";
import { applyMailPolicy } from "../src/mail/policy.ts";
import type { MailConfig } from "../src/mail/rules.ts";
import {
  EpochMs,
  MailMessageId,
  SourceMessageId,
  readMailConfig,
} from "../src/mail/rules.ts";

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
  readonly directSchoolDomains?: readonly string[];
}): MailConfig {
  const providerKind = overrides?.providerKind ?? "gog";
  const provider =
    providerKind === "gog"
      ? {
          kind: "gog",
          account: "member@personal.test",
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
      compassSchoolIds: ["example.test"],
      directSchoolDomains: overrides?.directSchoolDomains ?? ["example.test"],
      ownAddresses: ["member@personal.test"],
      excludeSenderAddresses: ["billing@example.test"],
    }),
  );
}

function buildDirectMessage(overrides?: Partial<MailMessage>): MailMessage {
  return {
    originKind: "gog",
    sourceMessageId: mustParse(SourceMessageId.parse("msg-direct-1")),
    mailMessageId: mustParse(
      MailMessageId.parse("<direct-001@mail.example.test>"),
    ),
    internalDateMs: mustParse(
      EpochMs.parse(Date.parse("2025-12-10T09:00:00.000Z")),
    ),
    occurred: "2025-12-10T09:00:00.000Z",
    from: "Office <office@example.test>",
    subject: "Weekly Bulletin",
    bodyText: "Term calendar update.",
    bodyHtml: "",
    headers: [
      {
        name: "Authentication-Results",
        value: "mx.google.com; dkim=pass header.d=example.test",
      },
    ],
    labels: ["INBOX"],
    attachments: [],
    ...overrides,
  };
}

describe("direct sender check in applyMailPolicy", () => {
  test("refuses forged From with no DKIM, DKIM for another domain, and DKIM pass not in topmost header as DIRECT_SENDER_UNAUTHENTICATED", () => {
    const mailConfig = buildConfig({ directSchoolDomains: ["example.test"] });

    const noDkim = applyMailPolicy({
      message: buildDirectMessage({ headers: [] }),
      mailConfig,
    });
    expect(noDkim.kind, JSON.stringify(noDkim)).toBe("dead-letter");
    if (noDkim.kind === "dead-letter") {
      expect(noDkim.code, JSON.stringify(noDkim)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }

    const wrongDomain = applyMailPolicy({
      message: buildDirectMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=attacker.test",
          },
        ],
      }),
      mailConfig,
    });
    expect(wrongDomain.kind, JSON.stringify(wrongDomain)).toBe("dead-letter");
    if (wrongDomain.kind === "dead-letter") {
      expect(wrongDomain.code, JSON.stringify(wrongDomain)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }

    const lowerHeaderPass = applyMailPolicy({
      message: buildDirectMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=fail header.d=example.test",
          },
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=example.test",
          },
        ],
      }),
      mailConfig,
    });
    expect(lowerHeaderPass.kind, JSON.stringify(lowerHeaderPass)).toBe(
      "dead-letter",
    );
    if (lowerHeaderPass.kind === "dead-letter") {
      expect(lowerHeaderPass.code, JSON.stringify(lowerHeaderPass)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }

    const spoofedComment = applyMailPolicy({
      message: buildDirectMessage({
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; dkim=pass (fake header.d=example.test) header.d=attacker.test",
          },
        ],
      }),
      mailConfig,
    });
    expect(spoofedComment.kind, JSON.stringify(spoofedComment)).toBe(
      "dead-letter",
    );
    if (spoofedComment.kind === "dead-letter") {
      expect(spoofedComment.code, JSON.stringify(spoofedComment)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }

    const tldParent = applyMailPolicy({
      message: buildDirectMessage({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=test",
          },
        ],
      }),
      mailConfig,
    });
    expect(tldParent.kind, JSON.stringify(tldParent)).toBe("dead-letter");
    if (tldParent.kind === "dead-letter") {
      expect(tldParent.code, JSON.stringify(tldParent)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }
  });

  test("keeps direct mail with DKIM pass for the domain, for a subdomain, and for a parent domain of a subdomain", () => {
    const mailConfig = buildConfig({ directSchoolDomains: ["example.test"] });

    const exactDomain = applyMailPolicy({
      message: buildDirectMessage({
        from: "Office <office@example.test>",
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=example.test",
          },
        ],
      }),
      mailConfig,
    });
    expect(exactDomain.kind, JSON.stringify(exactDomain)).toBe("mail-item");

    const subdomainExact = applyMailPolicy({
      message: buildDirectMessage({
        from: "News <news@sub.example.test>",
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=sub.example.test",
          },
        ],
      }),
      mailConfig,
    });
    expect(subdomainExact.kind, JSON.stringify(subdomainExact)).toBe(
      "mail-item",
    );

    const subdomainParent = applyMailPolicy({
      message: buildDirectMessage({
        from: "News <news@sub.example.test>",
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=example.test",
          },
        ],
      }),
      mailConfig,
    });
    expect(subdomainParent.kind, JSON.stringify(subdomainParent)).toBe(
      "mail-item",
    );

    const gmailHeaderIdentity = applyMailPolicy({
      message: buildDirectMessage({
        from: "Office <office@example.test>",
        headers: [
          {
            name: "Authentication-Results",
            value:
              "mx.google.com; dkim=pass header.i=@example.test header.s=selector1",
          },
        ],
      }),
      mailConfig,
    });
    expect(gmailHeaderIdentity.kind, JSON.stringify(gmailHeaderIdentity)).toBe(
      "mail-item",
    );
  });

  test("fails closed on direct mail with no topmost Authentication-Results under if-present policy while keeping passing headers", () => {
    const ifPresentConfig = buildConfig({
      providerKind: "eml-folder",
      dkimPolicy: "if-present",
      directSchoolDomains: ["example.test"],
    });
    const offlineDefaultConfig = buildConfig({
      providerKind: "eml-folder",
      directSchoolDomains: ["example.test"],
    });

    const offlineNoHeader = applyMailPolicy({
      message: buildDirectMessage({
        originKind: "eml-folder",
        labels: [],
        headers: [],
      }),
      mailConfig: ifPresentConfig,
    });
    expect(offlineNoHeader.kind, JSON.stringify(offlineNoHeader)).toBe(
      "dead-letter",
    );
    if (offlineNoHeader.kind === "dead-letter") {
      expect(offlineNoHeader.code, JSON.stringify(offlineNoHeader)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }

    const offlineDefaultNoHeader = applyMailPolicy({
      message: buildDirectMessage({
        originKind: "eml-folder",
        labels: [],
        headers: [],
      }),
      mailConfig: offlineDefaultConfig,
    });
    expect(
      offlineDefaultNoHeader.kind,
      JSON.stringify(offlineDefaultNoHeader),
    ).toBe("dead-letter");
    if (offlineDefaultNoHeader.kind === "dead-letter") {
      expect(
        offlineDefaultNoHeader.code,
        JSON.stringify(offlineDefaultNoHeader),
      ).toBe("DIRECT_SENDER_UNAUTHENTICATED");
    }

    const offlineBadHeader = applyMailPolicy({
      message: buildDirectMessage({
        originKind: "eml-folder",
        labels: [],
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=fail header.d=example.test",
          },
        ],
      }),
      mailConfig: ifPresentConfig,
    });
    expect(offlineBadHeader.kind, JSON.stringify(offlineBadHeader)).toBe(
      "dead-letter",
    );
    if (offlineBadHeader.kind === "dead-letter") {
      expect(offlineBadHeader.code, JSON.stringify(offlineBadHeader)).toBe(
        "DIRECT_SENDER_UNAUTHENTICATED",
      );
    }

    const offlinePassingHeader = applyMailPolicy({
      message: buildDirectMessage({
        originKind: "eml-folder",
        labels: [],
        headers: [
          {
            name: "Authentication-Results",
            value: "mail.example.test; dkim=pass header.d=example.test",
          },
        ],
      }),
      mailConfig: ifPresentConfig,
    });
    expect(
      offlinePassingHeader.kind,
      JSON.stringify(offlinePassingHeader),
    ).toBe("mail-item");
  });

  test("property-style class test: direct sender check across generated domain and signing pairs", () => {
    const mailConfig = buildConfig({
      directSchoolDomains: ["example.test", "alpha-org.test"],
    });
    const validCases = [
      { sender: "a@example.test", signing: "example.test" },
      { sender: "b@news.example.test", signing: "news.example.test" },
      { sender: "c@news.example.test", signing: "example.test" },
      { sender: "d@deep.news.example.test", signing: "news.example.test" },
      { sender: "e@mail.alpha-org.test", signing: "alpha-org.test" },
    ];
    for (const pair of validCases) {
      const result = applyMailPolicy({
        message: buildDirectMessage({
          from: pair.sender,
          headers: [
            {
              name: "Authentication-Results",
              value: `mx.google.com; dkim=pass header.d=${pair.signing}`,
            },
          ],
        }),
        mailConfig,
      });
      expect(result.kind, JSON.stringify({ pair, result })).toBe("mail-item");
    }

    const invalidCases = [
      { sender: "a@example.test", signing: "sub.example.test" },
      { sender: "b@news.example.test", signing: "other.example.test" },
      { sender: "c@example.test", signing: "alpha-org.test" },
      { sender: "d@example.test", signing: "test" },
    ];
    for (const pair of invalidCases) {
      const result = applyMailPolicy({
        message: buildDirectMessage({
          from: pair.sender,
          headers: [
            {
              name: "Authentication-Results",
              value: `mx.google.com; dkim=pass header.d=${pair.signing}`,
            },
          ],
        }),
        mailConfig,
      });
      expect(result.kind, JSON.stringify({ pair, result })).toBe("dead-letter");
      if (result.kind === "dead-letter") {
        expect(result.code, JSON.stringify({ pair, result })).toBe(
          "DIRECT_SENDER_UNAUTHENTICATED",
        );
      }
    }
  });
});
