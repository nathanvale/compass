import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { buildCli } from "../src/commands.ts";
import type { MailMessage, MailSource } from "../src/mail/attachment.ts";
import { applyMailPolicy } from "../src/mail/policy.ts";
import type { MailConfig } from "../src/mail/rules.ts";
import {
  EpochMs,
  MailMessageId,
  SourceMessageId,
  readMailConfig,
} from "../src/mail/rules.ts";
import { applyMailWindowPolicy } from "../src/mail/window.ts";
import { readRuleRecord } from "../src/portal/rules.ts";
import {
  runMailEnvelope,
  unusedMailPortalProbe,
  writeMailConfigOnly,
} from "./support/mail-export-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function createTempFolder(prefix: string): string {
  const folder = testFolder(prefix);
  tempFolders.push(folder);
  return folder;
}

function mustParse<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: string },
): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

function buildConfig(overrides?: {
  readonly directSchoolDomains?: readonly string[];
}): MailConfig {
  return mustParse(
    readMailConfig({
      provider: { kind: "gog", account: "member@personal.test" },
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

describe("drop reason counts and look-alike sender reporting", () => {
  test("classifies look-alike senders with locator or id, omits body and subject, and counts unrelated drops without listing them", () => {
    const mailConfig = buildConfig({
      directSchoolDomains: ["example.test", "portal-hub.test"],
    });
    const lookAlikeId = mustParse(
      MailMessageId.parse("<look-alike-1@examp1e.test>"),
    );
    const messages: MailMessage[] = [
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-look-alike-1")),
        mailMessageId: lookAlikeId,
        from: "Office <office@examp1e.test>",
        subject: "PRIVATE_LOOKALIKE_SUBJECT_999",
        bodyText: "PRIVATE_LOOKALIKE_BODY_999",
      }),
      buildDirectMessage({
        originKind: "eml-folder",
        sourceMessageId: mustParse(
          SourceMessageId.parse(
            "eml:2025-12-10_PRIVATE_FILENAME_SUBJECT_777.eml",
          ),
        ),
        mailMessageId: null,
        from: "Office <office@example-test.test>",
        subject: "SECOND_PRIVATE_SUBJECT",
        bodyText: "SECOND_PRIVATE_BODY",
      }),
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-personal")),
        mailMessageId: mustParse(
          MailMessageId.parse("<friend-1@unrelated-personal.test>"),
        ),
        from: "Friend <friend@unrelated-personal.test>",
        subject: "Personal dinner plans",
        bodyText: "See you at 7pm.",
      }),
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-own")),
        from: "member@personal.test",
      }),
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-sent")),
        labels: ["SENT"],
      }),
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-invalid-from")),
        from: "not-an-address",
      }),
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-excluded")),
        from: "Billing <billing@example.test>",
      }),
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-unlisted")),
        from: "Staff <compass@compass.email>",
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=compass.email",
          },
          { name: "X-CompassSchoolId", value: "other-org.test" },
        ],
      }),
      buildDirectMessage({
        sourceMessageId: mustParse(SourceMessageId.parse("src-platform")),
        from: "Compass <compass@compass.email>",
        subject: "New Login Alert",
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.google.com; dkim=pass header.d=compass.email",
          },
          { name: "X-CompassSchoolId", value: "example.test" },
        ],
      }),
    ];

    const windowResult = applyMailWindowPolicy({
      messages,
      failures: [],
      mailConfig,
      fallbackOccurred: "2025-12-16T00:00:00.000Z",
      maxAttachmentBytes: 50 * 1024 * 1024,
    });

    expect(windowResult.droppedCount).toBe(9);
    expect(windowResult.droppedByCode).toEqual({
      EXCLUDED_LABEL: 1,
      EXCLUDED_SENDER: 1,
      INVALID_FROM_ADDRESS: 1,
      KNOWN_PLATFORM_SUBJECT: 1,
      LOOKALIKE_SENDER: 2,
      OUT_OF_SCOPE_SENDER: 1,
      OWN_ADDRESS: 1,
      UNLISTED_SCHOOL_ID: 1,
    });
    expect(windowResult.lookAlikeSenders).toHaveLength(2);
    expect(windowResult.lookAlikeSenders[0]).toEqual({
      senderDomain: "examp1e.test",
      resembledDomain: "example.test",
      messageRef:
        "compass:mail/v1.bypwtpyzskoh6ykjyuapz33j4g4dyoyluc7dj3j25bkojlvdnucdq",
      repairAction:
        'Add "examp1e.test" to directSchoolDomains in your private mail.json config if this is a real sender.',
    });
    expect(windowResult.lookAlikeSenders[1]).toEqual({
      senderDomain: "example-test.test",
      resembledDomain: "example.test",
      messageRef: "eml-folder:sha256:ce25503763367692",
      repairAction:
        'Add "example-test.test" to directSchoolDomains in your private mail.json config if this is a real sender.',
    });

    const serialized = JSON.stringify(windowResult.lookAlikeSenders);
    expect(serialized).not.toContain("PRIVATE_LOOKALIKE_SUBJECT_999");
    expect(serialized).not.toContain("PRIVATE_LOOKALIKE_BODY_999");
    expect(serialized).not.toContain("SECOND_PRIVATE_SUBJECT");
    expect(serialized).not.toContain("SECOND_PRIVATE_BODY");
    expect(serialized).not.toContain("PRIVATE_FILENAME_SUBJECT_777");
    expect(serialized).not.toContain(".eml");
    expect(serialized).not.toContain("unrelated-personal.test");
  });

  test("property-style class test: detects confusables, extra hyphen, and small edit distance while ignoring unrelated domains", () => {
    const mailConfig = buildConfig({
      directSchoolDomains: ["example.test", "orange.test"],
    });
    const lookAlikeDomains = [
      "examp1e.test",
      "exarnple.test",
      "ex-ample.test",
      "example-test.test",
      "exmaple.test",
      "exampl.test",
      "mail.examp1e.test",
      "0range.test",
    ];
    for (const domain of lookAlikeDomains) {
      const outcome = applyMailPolicy({
        message: buildDirectMessage({ from: `alerts@${domain}` }),
        mailConfig,
      });
      expect(outcome.kind, JSON.stringify({ domain, outcome })).toBe("drop");
      if (outcome.kind === "drop") {
        expect(outcome.code, JSON.stringify({ domain, outcome })).toBe(
          "LOOKALIKE_SENDER",
        );
      }
    }

    const unrelatedDomains = [
      "personal.test",
      "newsletter.invalid",
      "payments.vendor.test",
      "family-chat.example.org",
    ];
    for (const domain of unrelatedDomains) {
      const outcome = applyMailPolicy({
        message: buildDirectMessage({ from: `hello@${domain}` }),
        mailConfig,
      });
      expect(outcome.kind, JSON.stringify({ domain, outcome })).toBe("drop");
      if (outcome.kind === "drop") {
        expect(outcome.code, JSON.stringify({ domain, outcome })).toBe(
          "OUT_OF_SCOPE_SENDER",
        );
      }
    }
  });

  test("exercises confusable fold, hyphen strip, and short-domain length threshold without branch masking", () => {
    const longConfig = buildConfig({
      directSchoolDomains: ["example.test"],
    });

    const confusableOnly = applyMailPolicy({
      message: buildDirectMessage({ from: "alerts@exarnp1e.test" }),
      mailConfig: longConfig,
    });
    expect(confusableOnly.kind, JSON.stringify(confusableOnly)).toBe("drop");
    if (confusableOnly.kind === "drop") {
      expect(confusableOnly.code, JSON.stringify(confusableOnly)).toBe(
        "LOOKALIKE_SENDER",
      );
    }

    const hyphenStripOnly = applyMailPolicy({
      message: buildDirectMessage({ from: "alerts@ex-am-pl-e.test" }),
      mailConfig: longConfig,
    });
    expect(hyphenStripOnly.kind, JSON.stringify(hyphenStripOnly)).toBe("drop");
    if (hyphenStripOnly.kind === "drop") {
      expect(hyphenStripOnly.code, JSON.stringify(hyphenStripOnly)).toBe(
        "LOOKALIKE_SENDER",
      );
    }

    const longDistanceTwo = applyMailPolicy({
      message: buildDirectMessage({ from: "alerts@examp.test" }),
      mailConfig: longConfig,
    });
    expect(longDistanceTwo.kind, JSON.stringify(longDistanceTwo)).toBe("drop");
    if (longDistanceTwo.kind === "drop") {
      expect(longDistanceTwo.code, JSON.stringify(longDistanceTwo)).toBe(
        "LOOKALIKE_SENDER",
      );
    }

    const shortConfig = buildConfig({
      directSchoolDomains: ["abc.io"],
    });

    const shortDistanceOne = applyMailPolicy({
      message: buildDirectMessage({ from: "alerts@abd.io" }),
      mailConfig: shortConfig,
    });
    expect(shortDistanceOne.kind, JSON.stringify(shortDistanceOne)).toBe(
      "drop",
    );
    if (shortDistanceOne.kind === "drop") {
      expect(shortDistanceOne.code, JSON.stringify(shortDistanceOne)).toBe(
        "LOOKALIKE_SENDER",
      );
    }

    const shortDistanceTwo = applyMailPolicy({
      message: buildDirectMessage({ from: "alerts@ade.io" }),
      mailConfig: shortConfig,
    });
    expect(shortDistanceTwo.kind, JSON.stringify(shortDistanceTwo)).toBe(
      "drop",
    );
    if (shortDistanceTwo.kind === "drop") {
      expect(shortDistanceTwo.code, JSON.stringify(shortDistanceTwo)).toBe(
        "OUT_OF_SCOPE_SENDER",
      );
    }
  });

  test("compass mail export reports droppedByCode, lookAlikeSenders, and Repair lines without leaking body, subject, or personal senders", async () => {
    const root = createTempFolder("cmp-300-export-");
    const configDir = writeMailConfigOnly(root, {
      provider: { kind: "gog", account: "member@personal.test" },
      compassSchoolIds: ["example.test"],
      directSchoolDomains: ["example.test"],
      ownAddresses: ["member@personal.test"],
    });
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");
    const lookAlikeMessageId = mustParse(
      MailMessageId.parse("<look-alike-export@examp1e.test>"),
    );

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ready" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            buildDirectMessage({
              sourceMessageId: mustParse(SourceMessageId.parse("src-good")),
              mailMessageId: mustParse(
                MailMessageId.parse("<good@example.test>"),
              ),
              from: "Office <office@example.test>",
              headers: [
                {
                  name: "Authentication-Results",
                  value: "mx.google.com; dkim=pass header.d=example.test",
                },
              ],
            }),
            buildDirectMessage({
              sourceMessageId: mustParse(SourceMessageId.parse("src-forged")),
              mailMessageId: mustParse(
                MailMessageId.parse("<forged@example.test>"),
              ),
              from: "Office <office@example.test>",
              headers: [],
            }),
            buildDirectMessage({
              sourceMessageId: mustParse(
                SourceMessageId.parse("src-look-alike"),
              ),
              mailMessageId: lookAlikeMessageId,
              from: "Office <office@examp1e.test>",
              subject: "SECRET_LOOKALIKE_SUBJECT",
              bodyText: "SECRET_LOOKALIKE_BODY",
            }),
            buildDirectMessage({
              originKind: "eml-folder",
              sourceMessageId: mustParse(
                SourceMessageId.parse(
                  "eml:2025-12-10_PRIVATE_FILENAME_SUBJECT_777.eml",
                ),
              ),
              mailMessageId: null,
              from: "Office <office@example-test.test>",
              subject: "SECRET_NO_MSGID_SUBJECT",
              bodyText: "SECRET_NO_MSGID_BODY",
            }),
            buildDirectMessage({
              sourceMessageId: mustParse(SourceMessageId.parse("src-personal")),
              mailMessageId: mustParse(
                MailMessageId.parse("<personal@friends.test>"),
              ),
              from: "Friend <friend@friends.test>",
              subject: "Weekend catchup",
              bodyText: "Coffee on Saturday?",
            }),
          ],
          failures: [],
        }),
      downloadAttachment: () =>
        Promise.reject(new Error("unexpected download")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
      clock: () => Date.parse("2025-12-16T10:00:00.000Z"),
    });

    const exportedRun = await runInProcess(
      cli.contract,
      cli.setup,
    )([
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "example-record",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(exportedRun.kind, JSON.stringify(exportedRun)).toBe("envelope");
    if (exportedRun.kind !== "envelope") return;
    expect(exportedRun.exitCode, JSON.stringify(exportedRun.envelope)).toBe(0);
    expect(exportedRun.envelope.result.data).toMatchObject({
      exportedCount: 1,
      droppedCount: 3,
      droppedByCode: {
        LOOKALIKE_SENDER: 2,
        OUT_OF_SCOPE_SENDER: 1,
      },
      deadLetterCount: 1,
      newDeadLetterCount: 1,
    });

    const rawLookAlikes = readRuleRecord(
      exportedRun.envelope.result.data,
      "lookAlikeSenders",
    );
    expect(Array.isArray(rawLookAlikes)).toBe(true);
    expect(rawLookAlikes).toHaveLength(2);
    expect(rawLookAlikes).toEqual([
      {
        senderDomain: "examp1e.test",
        resembledDomain: "example.test",
        messageRef:
          "compass:mail/v1.b3nshfolaerqf3crnbatu3jmodhlihp3nouoybs5pl24tsidkjbgq",
        repairAction:
          'Add "examp1e.test" to directSchoolDomains in your private mail.json config if this is a real sender.',
      },
      {
        senderDomain: "example-test.test",
        resembledDomain: "example.test",
        messageRef: "eml-folder:sha256:ce25503763367692",
        repairAction:
          'Add "example-test.test" to directSchoolDomains in your private mail.json config if this is a real sender.',
      },
    ]);

    expect(exportedRun.envelope.message).toContain("LOOKALIKE_SENDER=2");
    expect(exportedRun.envelope.message).toContain("OUT_OF_SCOPE_SENDER=1");
    expect(exportedRun.envelope.message).toContain("examp1e.test");
    expect(exportedRun.envelope.message).toContain("example.test");
    expect(exportedRun.envelope.message).toContain("Repair:");
    expect(exportedRun.envelope.message).toContain("mail.json");
    expect(exportedRun.envelope.message).not.toContain(
      "SECRET_LOOKALIKE_SUBJECT",
    );
    expect(exportedRun.envelope.message).not.toContain("SECRET_LOOKALIKE_BODY");
    expect(exportedRun.envelope.message).not.toContain(
      "PRIVATE_FILENAME_SUBJECT_777",
    );
    expect(exportedRun.envelope.message).not.toContain(".eml");
    expect(exportedRun.envelope.message).not.toContain("friends.test");

    const dlq = await runMailEnvelope(cli, [
      "mail",
      "dead-letter",
      "--out-dir",
      outDir,
      "--json",
    ]);
    expect(dlq.exitCode, JSON.stringify(dlq.result)).toBe(0);
    const entries = readRuleRecord(dlq.result.data, "entries");
    expect(Array.isArray(entries)).toBe(true);
    const codes = Array.isArray(entries)
      ? entries.map((entry) => readRuleRecord(entry, "code"))
      : [];
    expect(codes).toEqual(["DIRECT_SENDER_UNAUTHENTICATED"]);
  });
});
