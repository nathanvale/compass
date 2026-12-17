import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkBatch } from "agent-wiki-core/ingestion";
import {
  feedIngestionDeclarations,
  sourceLocatorAdapter,
} from "../src/commands/source-locator-adapter.ts";
import {
  snapshotArchiveTree,
  withReadOnlyArchive,
} from "./support/feed-conformance-fixture.ts";
import { rawBinaryPdfBytes } from "./support/feed-ingestion-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const cliEntry = join(import.meta.dir, "../src/cli.ts");
const tempFolders: string[] = [];

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function spawnCli(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  cwd: string,
) {
  return Bun.spawnSync(
    [process.execPath, "--no-env-file", "run", cliEntry, ...argv],
    {
      cwd,
      env: { PATH: process.env.PATH ?? "", ...env },
      stdin: new Uint8Array(),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

function readJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected JSON object from CLI stdout.");
  }
  return Object.fromEntries(Object.entries(parsed));
}

function readNestedObject(
  parent: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = parent[key];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected object property "${key}".`);
  }
  return Object.fromEntries(Object.entries(value));
}

function readBatchLocators(batch: Record<string, unknown>): string[] {
  const items = batch.items;
  if (!Array.isArray(items)) throw new Error("Expected BatchV1 items array.");
  return items.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error("Expected BatchV1 item object.");
    }
    const locator: unknown = Reflect.get(entry, "locator");
    if (typeof locator !== "string") {
      throw new Error("Expected string locator on BatchV1 item.");
    }
    return locator;
  });
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function buildSmokeEmlFolder(root: string): {
  readonly emlDir: string;
  readonly downloadUuid: string;
  readonly mimePdfBytes: Buffer;
} {
  const emlDir = join(root, "eml");
  mkdirSync(emlDir, { recursive: true });
  const downloadUuid = "12345678-1234-4123-8123-123456789abc";
  const mimePdfBytes = Buffer.concat([
    rawBinaryPdfBytes,
    Buffer.from("\n%smoke-mime-pdf\n", "utf8"),
  ]);

  const mailWithMimeAndDownload = [
    "From: School Office <compass@compass.email>",
    "To: parent@example.com",
    "Subject: Term 4 Camp Notice",
    "Date: Thu, 10 Dec 2026 09:00:00 +0000",
    "Message-ID: <smoke-mail-1@example-vic.compass.education>",
    "Authentication-Results: mx.google.com; dkim=pass header.d=compass.email",
    "X-CompassSchoolId: school-a.vic.edu.au",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b_smoke"',
    "",
    "--b_smoke",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    "Camp departs Monday morning at 8am sharp. Please return the signed slip and review the packing guide:",
    `https://example-vic.compass.education/Services/FileDownload/EmailAttachmentHandler?file=${downloadUuid}&fileName=camp-info.pdf`,
    "--b_smoke",
    'Content-Type: application/pdf; name="permission.pdf"',
    'Content-Disposition: attachment; filename="permission.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    mimePdfBytes.toString("base64"),
    "--b_smoke--",
    "",
  ].join("\r\n");

  const newsStubEml = [
    "From: School Office <compass@compass.email>",
    "To: parent@example.com",
    "Subject: Compass News: Sports Day Update",
    "Date: Thu, 10 Dec 2026 09:30:00 +0000",
    "Message-ID: <smoke-news-1@example-vic.compass.education>",
    "Authentication-Results: mx.google.com; dkim=pass header.d=compass.email",
    "X-CompassSchoolId: school-a.vic.edu.au",
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    "View news item: https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?newsItemId=9001",
    "",
  ].join("\r\n");

  const deadLetterEml = [
    "From: School Office <compass@compass.email>",
    "To: parent@example.com",
    "Subject: Missing Message ID Notice",
    "Date: Thu, 10 Dec 2026 09:45:00 +0000",
    "Authentication-Results: mx.google.com; dkim=pass header.d=compass.email",
    "X-CompassSchoolId: school-a.vic.edu.au",
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    "This message intentionally omits Message-ID so it enters dead-letter.",
    "",
  ].join("\r\n");

  writeFileSync(join(emlDir, "01-mail.eml"), mailWithMimeAndDownload, "utf8");
  writeFileSync(join(emlDir, "02-news-stub.eml"), newsStubEml, "utf8");
  writeFileSync(join(emlDir, "03-dead-letter.eml"), deadLetterEml, "utf8");
  return { emlDir, downloadUuid, mimePdfBytes };
}

describe("verify-cli real subprocess Mail, Capture, and offline OriginalResolver smoke", () => {
  test("drives full Mail + Capture CLI workflow end-to-end and resolves every emitted locator offline", async () => {
    const root = testFolder("compass-verify-mail-capture-");
    tempFolders.push(root);
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const outDir = join(root, "out");
    const captureInputsDir = join(root, "capture-inputs");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(captureInputsDir, { recursive: true, mode: 0o700 });

    const { emlDir, downloadUuid, mimePdfBytes } = buildSmokeEmlFolder(root);
    const mailConfigPath = join(configDir, "mail.json");
    writeFileSync(
      mailConfigPath,
      JSON.stringify(
        {
          provider: { kind: "eml-folder", folderPath: emlDir },
          compassSchoolIds: ["school-a.vic.edu.au"],
          directSchoolDomains: ["school-a.vic.edu.au"],
          ownAddresses: ["parent@example.com"],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    chmodSync(mailConfigPath, 0o600);
    chmodSync(configDir, 0o700);

    const env = {
      COMPASS_CONFIG_DIR: configDir,
      COMPASS_STATE_DIR: stateDir,
    };

    const statusRun = spawnCli(["mail", "status", "--json"], env, root);
    expect(
      statusRun.exitCode,
      `${statusRun.stderr.toString()}${statusRun.stdout.toString()}`,
    ).toBe(0);
    expect(readJsonRecord(statusRun.stdout.toString())).toMatchObject({
      result: {
        commandIdentity: "compass.mail.status",
        causeCode: "SUCCESS_UNCHANGED",
        data: { ready: true, providerKind: "eml-folder" },
      },
    });

    const mailBatchPath1 = join(root, "mail-batch-1.json");
    const mailBatchPath2 = join(root, "mail-batch-2.json");
    const mailBatchMergedPath = join(root, "mail-batch-merged.json");
    const captureBatchPath = join(root, "capture-batch.json");
    const mailExportBaseArgs = [
      "mail",
      "export",
      "--since",
      "2026-12-10T00:00:00Z",
      "--until",
      "2026-12-11T00:00:00Z",
      "--record",
      "person/student-1",
      "--out-dir",
      outDir,
      "--json",
    ];
    const export1 = spawnCli(
      [...mailExportBaseArgs, "--batch-out", mailBatchPath1],
      env,
      root,
    );
    expect(
      export1.exitCode,
      `${export1.stderr.toString()}${export1.stdout.toString()}`,
    ).toBe(0);
    const batch1 = readJsonRecord(readFileSync(mailBatchPath1, "utf8"));
    expect(checkBatch(batch1, feedIngestionDeclarations).ok).toBe(true);
    const locators1 = readBatchLocators(batch1);
    expect(locators1).toHaveLength(2);

    const expectedMimeHash = createHash("sha256")
      .update(mimePdfBytes)
      .digest("hex");
    const mimeBlobPath = join(outDir, "blobs", "sha256", expectedMimeHash);
    expect(sha256File(mimeBlobPath)).toBe(expectedMimeHash);
    expect(statSync(mimeBlobPath).mode & 0o777).toBe(0o600);

    const beforeIdempotentTree = snapshotArchiveTree(outDir);
    const export2 = spawnCli(
      [...mailExportBaseArgs, "--batch-out", mailBatchPath2],
      env,
      root,
    );
    expect(
      export2.exitCode,
      `${export2.stderr.toString()}${export2.stdout.toString()}`,
    ).toBe(0);
    const batch2 = readJsonRecord(readFileSync(mailBatchPath2, "utf8"));
    expect(readBatchLocators(batch2)).toEqual(locators1);
    const stripDeadLetterHash = (rows: readonly string[]) =>
      rows.filter((row) => !row.startsWith("entry:dead-letter.json:"));
    expect(stripDeadLetterHash(snapshotArchiveTree(outDir))).toEqual(
      stripDeadLetterHash(beforeIdempotentTree),
    );

    const dlqRun = spawnCli(
      ["mail", "dead-letter", "--out-dir", outDir, "--json"],
      env,
      root,
    );
    expect(
      dlqRun.exitCode,
      `${dlqRun.stderr.toString()}${dlqRun.stdout.toString()}`,
    ).toBe(0);
    const dlqData = readNestedObject(
      readNestedObject(readJsonRecord(dlqRun.stdout.toString()), "result"),
      "data",
    );
    const dlqEntries = Array.isArray(dlqData.entries) ? dlqData.entries : [];
    expect(dlqEntries).toHaveLength(1);

    const stubsRun = spawnCli(
      ["capture", "stubs", "--out-dir", outDir, "--json"],
      env,
      root,
    );
    expect(
      stubsRun.exitCode,
      `${stubsRun.stderr.toString()}${stubsRun.stdout.toString()}`,
    ).toBe(0);
    const stubsData = readNestedObject(
      readNestedObject(readJsonRecord(stubsRun.stdout.toString()), "result"),
      "data",
    );
    const openStubs = Array.isArray(stubsData.stubs) ? stubsData.stubs : [];
    expect(openStubs).toHaveLength(2);
    const newsStubId = "news-9001";
    const downloadStubId = `download-${downloadUuid}`;

    const newsText = "Sports Day starts at 9:15am on Friday.";
    const newsFilePath = join(captureInputsDir, "sports-day.txt");
    writeFileSync(newsFilePath, newsText, "utf8");
    const addNews = spawnCli(
      [
        "capture",
        "add",
        "--stub-id",
        newsStubId,
        "--file",
        newsFilePath,
        "--out-dir",
        outDir,
        "--json",
      ],
      env,
      root,
    );
    expect(
      addNews.exitCode,
      `${addNews.stderr.toString()}${addNews.stdout.toString()}`,
    ).toBe(0);

    const downloadPdfBytes = Buffer.concat([
      rawBinaryPdfBytes,
      Buffer.from("\n%camp-info-pdf\n", "utf8"),
    ]);
    const downloadFilePath = join(captureInputsDir, "camp-info.pdf");
    writeFileSync(downloadFilePath, downloadPdfBytes);
    const addDownload = spawnCli(
      [
        "capture",
        "add",
        "--stub-id",
        downloadStubId,
        "--file",
        downloadFilePath,
        "--out-dir",
        outDir,
        "--json",
      ],
      env,
      root,
    );
    expect(
      addDownload.exitCode,
      `${addDownload.stderr.toString()}${addDownload.stdout.toString()}`,
    ).toBe(0);

    const standaloneText = "Year 5 reading list for summer break.";
    const standalonePath = join(captureInputsDir, "reading-list.md");
    writeFileSync(standalonePath, standaloneText, "utf8");
    const addStandalone = spawnCli(
      [
        "capture",
        "add",
        "--file",
        standalonePath,
        "--title",
        "Summer Reading List",
        "--occurred",
        "2026-12-10T11:00:00Z",
        "--out-dir",
        outDir,
        "--json",
      ],
      env,
      root,
    );
    expect(
      addStandalone.exitCode,
      `${addStandalone.stderr.toString()}${addStandalone.stdout.toString()}`,
    ).toBe(0);

    const mergedExport = spawnCli(
      [...mailExportBaseArgs, "--batch-out", mailBatchMergedPath],
      env,
      root,
    );
    expect(
      mergedExport.exitCode,
      `${mergedExport.stderr.toString()}${mergedExport.stdout.toString()}`,
    ).toBe(0);
    const mergedBatch = readJsonRecord(
      readFileSync(mailBatchMergedPath, "utf8"),
    );
    expect(checkBatch(mergedBatch, feedIngestionDeclarations).ok).toBe(true);
    const mergedLocators = readBatchLocators(mergedBatch);
    expect(mergedLocators).toHaveLength(4);
    expect(
      mergedLocators.some((loc) => loc.startsWith("compass:mail/v1.")),
    ).toBe(true);
    expect(
      mergedLocators.filter((loc) =>
        loc.startsWith("compass:mail/attachment/v1."),
      ),
    ).toHaveLength(2);
    expect(
      mergedLocators.some((loc) => loc.startsWith("compass:feed/v1.")),
    ).toBe(true);

    const captureExport = spawnCli(
      [
        "capture",
        "export",
        "--since",
        "2026-12-10T00:00:00Z",
        "--until",
        "2026-12-11T00:00:00Z",
        "--record",
        "person/student-1",
        "--out-dir",
        outDir,
        "--batch-out",
        captureBatchPath,
        "--json",
      ],
      env,
      root,
    );
    expect(
      captureExport.exitCode,
      `${captureExport.stderr.toString()}${captureExport.stdout.toString()}`,
    ).toBe(0);
    const captureBatch = readJsonRecord(readFileSync(captureBatchPath, "utf8"));
    expect(captureBatch.source).toBe("compass-capture");
    expect(checkBatch(captureBatch, feedIngestionDeclarations).ok).toBe(true);
    const captureLocators = readBatchLocators(captureBatch);
    expect(captureLocators).toHaveLength(1);
    expect(captureLocators[0]?.startsWith("compass-capture:item/v1.")).toBe(
      true,
    );

    const beforeOfflineReadTree = snapshotArchiveTree(outDir);
    const offlineResolver = sourceLocatorAdapter({ outputFolder: outDir });
    const expectedDownloadHash = createHash("sha256")
      .update(downloadPdfBytes)
      .digest("hex");
    const matchedAttachmentHashes = new Set<string>();

    await withReadOnlyArchive(outDir, async () => {
      for (const locator of [...mergedLocators, ...captureLocators]) {
        const outcome = await offlineResolver(locator);
        expect(outcome.status).toBe("found");
        if (outcome.status !== "found") continue;
        if (locator.startsWith("compass:mail/v1.")) {
          expect(outcome.text).toContain("Subject: Term 4 Camp Notice");
          expect(outcome.text).toContain("Camp departs Monday morning");
        } else if (locator.startsWith("compass:feed/v1.")) {
          expect(outcome.text).toBe(newsText);
        } else if (locator.startsWith("compass-capture:item/v1.")) {
          expect(outcome.text).toBe(standaloneText);
        } else if (locator.startsWith("compass:mail/attachment/v1.")) {
          expect(outcome.text).toContain("Archived Compass Mail Attachment");
          if (outcome.text.includes(`fingerprint: ${expectedMimeHash}`)) {
            matchedAttachmentHashes.add(expectedMimeHash);
          }
          if (outcome.text.includes(`fingerprint: ${expectedDownloadHash}`)) {
            matchedAttachmentHashes.add(expectedDownloadHash);
          }
        } else {
          throw new Error(
            `Unexpected locator prefix in smoke test: ${locator}`,
          );
        }
      }
    });
    expect(matchedAttachmentHashes).toEqual(
      new Set([expectedMimeHash, expectedDownloadHash]),
    );

    expect(snapshotArchiveTree(outDir)).toEqual(beforeOfflineReadTree);
  });
});
