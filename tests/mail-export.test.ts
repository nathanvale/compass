import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkBatch } from "agent-wiki-core/ingestion";
import { buildCli } from "../src/commands.ts";
import { feedIngestionDeclarations } from "../src/feed/rules.ts";
import type { MailSource } from "../src/mail/attachment.ts";
import {
  ContentFingerprint,
  MailMessageId,
  SourceMessageId,
} from "../src/mail/rules.ts";
import { readRuleRecord } from "../src/portal/rules.ts";
import {
  collectAllArchiveText,
  defaultMailExportConfig,
  makeHealthyMailMessage,
  makeMailAttachmentTarget,
  mustParseMailValue,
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

describe("compass mail export and compass mail dead-letter (AC-06, AC-07)", () => {
  test("exports verified BatchV1 written last, verifies 0700/0600 + SHA-256, strips secrets, and skips downloadAttachment on pass 2 (Claim Check)", async () => {
    const root = createTempFolder("compass-32-export-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "mail-batch.json");
    const attachmentPayload = Buffer.from("%PDF-1.7\nAssembly handout\n");
    const expectedSha = createHash("sha256")
      .update(attachmentPayload)
      .digest("hex");
    let downloadCalls = 0;

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ready" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            makeHealthyMailMessage(),
            makeHealthyMailMessage({
              sourceMessageId: mustParseMailValue(
                SourceMessageId.parse("gmail-stub"),
              ),
              mailMessageId: mustParseMailValue(
                MailMessageId.parse("<stub-200@me1-mail01.in.jdlf.com.au>"),
              ),
              from: "School A <compass@compass.email>",
              subject: "News: Sports Day",
              bodyText: "",
              bodyHtml:
                '<a href="https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=SECRET_STUB_999&amp;newsItemId=321&amp;schoolId=school-a.vic.edu.au&amp;userId=77">View</a>',
              attachments: [],
            }),
            makeHealthyMailMessage({
              sourceMessageId: mustParseMailValue(
                SourceMessageId.parse("gmail-drop"),
              ),
              mailMessageId: mustParseMailValue(
                MailMessageId.parse("<drop-300@me1-mail01.in.jdlf.com.au>"),
              ),
              headers: [
                {
                  name: "Authentication-Results",
                  value: "mx.google.com; dkim=pass header.d=compass.email",
                },
                { name: "X-CompassSchoolId", value: "other-school.vic.edu.au" },
              ],
              attachments: [],
            }),
          ],
          failures: [],
        }),
      downloadAttachment: ({ outputPath }) => {
        downloadCalls += 1;
        writeFileSync(outputPath, attachmentPayload, { mode: 0o600 });
        return Promise.resolve({
          ok: true,
          outputPath,
          bytes: attachmentPayload.byteLength,
          fingerprint: mustParseMailValue(
            ContentFingerprint.parse(expectedSha),
          ),
        });
      },
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
      clock: () => Date.parse("2025-12-16T10:00:00.000Z"),
    });

    const args = [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--lookback-days",
      "7",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--store-epoch",
      "2",
      "--json",
    ];

    const pass1 = await runMailEnvelope(cli, args);
    expect(pass1.exitCode, JSON.stringify(pass1.result)).toBe(0);
    expect(pass1.result.causeCode).toBe("SUCCESS_COMPLETED");
    expect(downloadCalls).toBe(1);
    expect(pass1.result.data).toMatchObject({
      exportedCount: 2,
      droppedCount: 1,
      portalStubCount: 1,
      deadLetterCount: 0,
      newDeadLetterCount: 0,
    });

    const batchJson: unknown = JSON.parse(readFileSync(batchOut, "utf8"));
    const checked = checkBatch(batchJson, feedIngestionDeclarations);
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    if (checked.ok) {
      expect(checked.value.source).toBe("compass");
      expect(Number(checked.value.storeEpoch)).toBe(2);
      expect(checked.value.items).toHaveLength(2);
    }

    const blobPath = join(outDir, "blobs", "sha256", expectedSha);
    expect(lstatSync(blobPath).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(outDir, "blobs", "sha256")).mode & 0o777).toBe(0o700);
    expect(
      createHash("sha256").update(readFileSync(blobPath)).digest("hex"),
    ).toBe(expectedSha);
    expect(collectAllArchiveText(outDir)).not.toContain("accessToken");

    const pass2 = await runMailEnvelope(cli, args);
    expect(pass2.exitCode, JSON.stringify(pass2.result)).toBe(0);
    expect(downloadCalls).toBe(1);
    expect(readFileSync(batchOut, "utf8")).toBe(
      `${JSON.stringify(batchJson, null, 2)}\n`,
    );
  });

  test("refuses --batch-out inside --out-dir and enforces BatchV1 item limit with DOMAIN_COMPASS_WINDOW_TRUNCATED", async () => {
    const root = createTempFolder("compass-32-guards-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchInside = join(outDir, "batch.json");
    const batchOutside = join(root, "batch.json");

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            makeHealthyMailMessage({ attachments: [] }),
            makeHealthyMailMessage({
              sourceMessageId: mustParseMailValue(
                SourceMessageId.parse("gmail-101"),
              ),
              mailMessageId: mustParseMailValue(
                MailMessageId.parse("<msg-101@me1-mail01.in.jdlf.com.au>"),
              ),
              attachments: [],
            }),
          ],
          failures: [],
        }),
      downloadAttachment: () =>
        Promise.reject(new Error("should not download")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
      maxBatchItems: 1,
    });

    const insideRes = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchInside,
      "--json",
    ]);
    expect(insideRes.exitCode, JSON.stringify(insideRes.result)).toBe(3);
    expect(insideRes.result.causeCode).toBe("DOMAIN_COMPASS_PATH_REFUSED");
    expect(existsSync(batchInside)).toBe(false);

    const truncatedRes = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOutside,
      "--json",
    ]);
    expect(truncatedRes.exitCode, JSON.stringify(truncatedRes.result)).toBe(3);
    expect(truncatedRes.result.causeCode).toBe(
      "DOMAIN_COMPASS_WINDOW_TRUNCATED",
    );
    expect(existsSync(batchOutside)).toBe(false);
  });

  test("isolates per-message poison failures (50 MiB + 1, exit 5, missing Message-ID), lists read-only via mail dead-letter, and auto-clears on redrive", async () => {
    const root = createTempFolder("compass-32-poison-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");
    const fiftyMiB = 50 * 1024 * 1024;
    let redriveMode = false;

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: redriveMode
            ? [
                makeHealthyMailMessage({
                  sourceMessageId: mustParseMailValue(
                    SourceMessageId.parse("gmail-ok"),
                  ),
                  mailMessageId: mustParseMailValue(
                    MailMessageId.parse("<ok-1@me1-mail01.in.jdlf.com.au>"),
                  ),
                  attachments: [],
                }),
                makeHealthyMailMessage({
                  sourceMessageId: mustParseMailValue(
                    SourceMessageId.parse("gmail-big"),
                  ),
                  mailMessageId: mustParseMailValue(
                    MailMessageId.parse("<big-1@me1-mail01.in.jdlf.com.au>"),
                  ),
                  attachments: [],
                }),
              ]
            : [
                makeHealthyMailMessage({
                  sourceMessageId: mustParseMailValue(
                    SourceMessageId.parse("gmail-ok"),
                  ),
                  mailMessageId: mustParseMailValue(
                    MailMessageId.parse("<ok-1@me1-mail01.in.jdlf.com.au>"),
                  ),
                  attachments: [],
                }),
                makeHealthyMailMessage({
                  sourceMessageId: mustParseMailValue(
                    SourceMessageId.parse("gmail-big"),
                  ),
                  mailMessageId: mustParseMailValue(
                    MailMessageId.parse("<big-1@me1-mail01.in.jdlf.com.au>"),
                  ),
                  attachments: [
                    makeMailAttachmentTarget("gmail-big", "2", fiftyMiB + 1),
                  ],
                }),
                makeHealthyMailMessage({
                  sourceMessageId: mustParseMailValue(
                    SourceMessageId.parse("gmail-nomid"),
                  ),
                  mailMessageId: null,
                  attachments: [],
                }),
              ],
          failures: redriveMode
            ? []
            : [
                {
                  sourceMessageId: mustParseMailValue(
                    SourceMessageId.parse("gmail-404"),
                  ),
                  reason: "gog exit 5 not_found",
                  code: "MESSAGE_NOT_FOUND",
                },
              ],
        }),
      downloadAttachment: () =>
        Promise.reject(
          new Error(
            "50 MiB + 1 must be refused pre-flight without downloading",
          ),
        ),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
      clock: () => Date.parse("2025-12-16T10:00:00.000Z"),
    });

    const first = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(first.exitCode, JSON.stringify(first.result)).toBe(0);
    expect(first.result.data).toMatchObject({
      exportedCount: 1,
      deadLetterCount: 3,
      newDeadLetterCount: 3,
    });

    const dlqList = await runMailEnvelope(cli, [
      "mail",
      "dead-letter",
      "--out-dir",
      outDir,
      "--json",
    ]);
    expect(dlqList.exitCode, JSON.stringify(dlqList.result)).toBe(0);
    expect(dlqList.result.causeCode).toBe("SUCCESS_UNCHANGED");
    const rawEntries = readRuleRecord(dlqList.result.data, "entries");
    const entryKeys = Array.isArray(rawEntries)
      ? rawEntries.flatMap((entry) => {
          const key = readRuleRecord(entry, "key");
          return typeof key === "string" ? [key] : [];
        })
      : [];
    expect(entryKeys.sort()).toEqual([
      "<big-1@me1-mail01.in.jdlf.com.au>",
      "gog:gmail-404",
      "gog:gmail-nomid",
    ]);

    redriveMode = true;
    const second = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(second.exitCode, JSON.stringify(second.result)).toBe(0);
    expect(second.result.data).toMatchObject({
      exportedCount: 2,
      deadLetterCount: 2,
      newDeadLetterCount: 0,
    });
  });
});
