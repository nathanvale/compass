import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkBatch } from "agent-wiki-core/ingestion";
import { buildCli } from "../src/commands.ts";
import { feedIngestionDeclarations } from "../src/feed-export.ts";
import type { MailSource } from "../src/mail-attachment.ts";
import { MailMessageId, SourceMessageId } from "../src/mail-config.ts";
import {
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

describe("compass mail export redrive, path guards, and real eml-folder source", () => {
  test("auto-clears fallback-keyed dead-letter entry (gog:gmail-404) when redrive succeeds with a valid Message-ID", async () => {
    const root = createTempFolder("compass-32-redrive-404-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");
    let recovered = false;

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve(
          recovered
            ? {
                ok: true,
                messages: [
                  makeHealthyMailMessage({
                    sourceMessageId: mustParseMailValue(
                      SourceMessageId.parse("gmail-404"),
                    ),
                    mailMessageId: mustParseMailValue(
                      MailMessageId.parse(
                        "<recovered-404@me1-mail01.in.jdlf.com.au>",
                      ),
                    ),
                    attachments: [],
                  }),
                ],
                failures: [],
              }
            : {
                ok: true,
                messages: [],
                failures: [
                  {
                    sourceMessageId: mustParseMailValue(
                      SourceMessageId.parse("gmail-404"),
                    ),
                    reason: "gog exit 5 not_found",
                    code: "GOG_NOT_FOUND",
                  },
                ],
              },
        ),
      downloadAttachment: () => Promise.reject(new Error("unused")),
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
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ];

    const pass1 = await runMailEnvelope(cli, args);
    expect(pass1.exitCode, JSON.stringify(pass1.result)).toBe(0);
    expect(pass1.result.data).toMatchObject({
      exportedCount: 0,
      deadLetterCount: 1,
      newDeadLetterCount: 1,
    });

    recovered = true;
    const pass2 = await runMailEnvelope(cli, args);
    expect(pass2.exitCode, JSON.stringify(pass2.result)).toBe(0);
    expect(pass2.result.data).toMatchObject({
      exportedCount: 1,
      deadLetterCount: 0,
      newDeadLetterCount: 0,
    });
  });

  test("refuses --batch-out inside --out-dir when accessed through a symlinked parent directory", async () => {
    const root = createTempFolder("compass-32-symlink-parent-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const realParent = join(root, "real");
    const linkParent = join(root, "link");
    mkdirSync(realParent, { recursive: true, mode: 0o700 });
    symlinkSync(realParent, linkParent);
    const outDir = join(realParent, "archive");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const batchOutViaLink = join(linkParent, "archive", "batch.json");

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({ ok: true, messages: [], failures: [] }),
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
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
      batchOutViaLink,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_PATH_REFUSED");
    expect(existsSync(join(outDir, "batch.json"))).toBe(false);
  });

  test("does not commit orphan portal-download stubs when a mail-item is poisoned during MIME attachment download", async () => {
    const root = createTempFolder("compass-32-orphan-stub-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");
    const downloadUuid = "550e8400-e29b-41d4-a716-446655440000";

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            makeHealthyMailMessage({
              bodyHtml: `<p>See form <a href="https://example-vic.compass.education/Services/FileDownload/EmailAttachmentHandler?file=${downloadUuid}&amp;fileName=Consent.pdf">Consent</a></p>`,
              attachments: [makeMailAttachmentTarget("gmail-100", "2", 32)],
            }),
          ],
          failures: [],
        }),
      downloadAttachment: () =>
        Promise.resolve({
          ok: false,
          causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
          reason: "Attachment part vanished",
          failureKind: "per-message-not-found",
        }),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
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
    expect(res.exitCode, JSON.stringify(res.result)).toBe(0);
    expect(res.result.data).toMatchObject({
      exportedCount: 0,
      portalStubCount: 0,
      deadLetterCount: 1,
    });
  });

  test("exports end-to-end through real buildFolderMailSource with eml-folder config", async () => {
    const root = createTempFolder("compass-32-eml-e2e-");
    const emlDir = join(root, "eml");
    mkdirSync(emlDir, { recursive: true, mode: 0o700 });
    const pdfPayload = Buffer.from("%PDF-1.7\nReal EML PDF\n");
    const expectedSha = createHash("sha256").update(pdfPayload).digest("hex");
    const boundary = "BOUNDARY_E2E_001";
    const emlContent = [
      "From: Teacher <compass@compass.email>",
      "To: parent@example.com",
      "Subject: Term 4 EML Notice",
      "Date: Wed, 10 Dec 2025 09:00:00 +0000",
      "Message-ID: <eml-e2e-001@me1-mail01.in.jdlf.com.au>",
      "X-CompassSchoolId: school-a.vic.edu.au",
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Please review the attached term 4 schedule.",
      `--${boundary}`,
      'Content-Type: application/pdf; name="schedule.pdf"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="schedule.pdf"',
      "",
      pdfPayload.toString("base64"),
      `--${boundary}--`,
      "",
    ].join("\r\n");
    writeFileSync(join(emlDir, "notice.eml"), emlContent, { mode: 0o600 });

    const configDir = writeMailConfigOnly(root, {
      provider: { kind: "eml-folder", folderPath: emlDir },
      compassSchoolIds: ["school-a.vic.edu.au"],
      directSchoolDomains: ["school-a.vic.edu.au"],
    });
    const outDir = join(root, "archive");
    const batchOut = join(root, "eml-batch.json");

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      clock: () => Date.parse("2025-12-16T10:00:00.000Z"),
    });

    const res = await runMailEnvelope(cli, [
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
    expect(res.exitCode, JSON.stringify(res.result)).toBe(0);
    expect(res.result.causeCode).toBe("SUCCESS_COMPLETED");
    expect(res.result.data).toMatchObject({
      exportedCount: 2,
      deadLetterCount: 0,
    });

    const batchJson: unknown = JSON.parse(readFileSync(batchOut, "utf8"));
    expect(checkBatch(batchJson, feedIngestionDeclarations).ok).toBe(true);
    expect(existsSync(join(outDir, "blobs", "sha256", expectedSha))).toBe(true);
  });
});
