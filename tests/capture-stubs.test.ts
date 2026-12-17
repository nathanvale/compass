import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkBatch, opaqueCode } from "agent-wiki-core/ingestion";
import { buildCli } from "../src/commands.ts";
import { feedIngestionDeclarations } from "../src/feed/rules.ts";
import { buildIngestionArchive } from "../src/archive/ingestion-archive.ts";
import type { MailSource } from "../src/mail/attachment.ts";
import {
  MailMessageId,
  PortalStubId,
  SchoolId,
  SourceMessageId,
} from "../src/mail/rules.ts";
import { FeedItemId, readRuleRecord } from "../src/portal/rules.ts";
import {
  defaultMailExportConfig,
  makeHealthyMailMessage,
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

function collectBatchFiles(root: string): readonly string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
        if (
          readRuleRecord(parsed, "version") === 1 &&
          Array.isArray(readRuleRecord(parsed, "items")) &&
          readRuleRecord(parsed, "window") !== undefined
        ) {
          found.push(full);
        }
      }
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

function independentFeedLocator(feedItemId: number): string {
  const encoded = opaqueCode(Buffer.from(String(feedItemId), "utf8"));
  if (!encoded.ok) throw new Error("Independent feed opaqueCode failed.");
  return `compass:feed/v1.${encoded.code}`;
}

function independentDownloadLocator(
  mailMessageId: string,
  downloadUuid: string,
): string {
  const digest = createHash("sha256")
    .update(
      `compass:mail/attachment:v1\0${mailMessageId}\0download:${downloadUuid.toLowerCase()}`,
      "utf8",
    )
    .digest();
  const encoded = opaqueCode(digest);
  if (!encoded.ok) throw new Error("Independent download opaqueCode failed.");
  return `compass:mail/attachment/v1.${encoded.code}`;
}

function exportMailWindow(
  cli: ReturnType<typeof buildCli>,
  outDir: string,
  batchOut: string,
) {
  return runMailEnvelope(cli, [
    "mail",
    "export",
    "--since",
    "2025-12-15T00:00:00Z",
    "--until",
    "2025-12-17T00:00:00Z",
    "--lookback-days",
    "0",
    "--record",
    "school-compass",
    "--out-dir",
    outDir,
    "--batch-out",
    batchOut,
  ]);
}

describe("Portal stub resolution and compass mail export merge (AC-09)", () => {
  test("resolves news-stub and portal-download stubs in publish-last order, refuses mismatch conflicts, and merges resolved stubs into compass mail export", async () => {
    const root = createTempFolder("compass-33-stubs-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "mail-batch.json");
    const archive = buildIngestionArchive({ outDir });

    const newsFeedId = mustParseMailValue(FeedItemId.parse(4242));
    const newsMailId = mustParseMailValue(
      MailMessageId.parse("<news-stub-4242@me1-mail01.in.jdlf.com.au>"),
    );
    const downloadMailId = mustParseMailValue(
      MailMessageId.parse("<download-stub-900@me1-mail01.in.jdlf.com.au>"),
    );
    const downloadUuid = "a1b2c3d4-1111-2222-3333-444455556666";
    const expectedNewsLocator = independentFeedLocator(newsFeedId.value);
    const expectedDownloadLocator = independentDownloadLocator(
      downloadMailId.value,
      downloadUuid,
    );

    const seeded = await archive.storeMailBatch({
      mailItems: [],
      portalStubs: [
        {
          stubId: mustParseMailValue(PortalStubId.parse("news-4242")),
          kind: "news-stub",
          feedItemId: newsFeedId,
          feedLocator: expectedNewsLocator,
          title: "News: Term 4 Concert",
          occurred: "2025-12-16T08:00:00.000Z",
          mailMessageId: newsMailId,
          schoolId: mustParseMailValue(SchoolId.parse("school-a.vic.edu.au")),
        },
        {
          stubId: mustParseMailValue(
            PortalStubId.parse(`download-${downloadUuid}`),
          ),
          kind: "portal-download",
          downloadUuid,
          name: "Concert Program.pdf",
          parentMailLocator: "compass:mail/v1.bparent",
          occurred: "2025-12-16T08:30:00.000Z",
          mailMessageId: downloadMailId,
        },
      ],
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2025-12-16T09:00:00.000Z",
    });
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true);

    const offlineCli = buildCli({
      configFolder: { ok: false, reason: "No config folder required offline." },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });
    const openBefore = await runMailEnvelope(offlineCli, [
      "capture",
      "stubs",
      "--out-dir",
      outDir,
    ]);
    expect(openBefore.exitCode, JSON.stringify(openBefore.result)).toBe(0);
    expect(readRuleRecord(openBefore.result.data, "filter")).toBe("open-only");
    const beforeStubs = readRuleRecord(openBefore.result.data, "stubs");
    expect(Array.isArray(beforeStubs) ? beforeStubs.length : -1).toBe(2);

    const newsPdf = join(root, "concert-news.pdf");
    const newsBytes = Buffer.from("%PDF-1.7\nTerm 4 Concert details\n");
    writeFileSync(newsPdf, newsBytes);
    const newsSha = createHash("sha256").update(newsBytes).digest("hex");

    const unknownStub = await runMailEnvelope(offlineCli, [
      "capture",
      "add",
      "--file",
      newsPdf,
      "--out-dir",
      outDir,
      "--stub-id",
      "does-not-exist",
    ]);
    expect(unknownStub.exitCode, JSON.stringify(unknownStub.result)).toBe(3);
    expect(unknownStub.result.causeCode).toBe(
      "DOMAIN_COMPASS_CAPTURE_CONFLICT",
    );

    const resolvedNews = await runMailEnvelope(offlineCli, [
      "capture",
      "add",
      "--file",
      newsPdf,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4242",
    ]);
    expect(resolvedNews.exitCode, JSON.stringify(resolvedNews.result)).toBe(0);
    expect(readRuleRecord(resolvedNews.result.data, "locator")).toBe(
      expectedNewsLocator,
    );
    expect(readRuleRecord(resolvedNews.result.data, "status")).toBe("staged");
    expect(collectBatchFiles(outDir)).toEqual([]);

    const replayNews = await runMailEnvelope(offlineCli, [
      "capture",
      "add",
      "--file",
      newsPdf,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4242",
    ]);
    expect(replayNews.exitCode, JSON.stringify(replayNews.result)).toBe(0);
    expect(readRuleRecord(replayNews.result.data, "status")).toBe(
      "already-present",
    );

    const differentPdf = join(root, "different-concert.pdf");
    writeFileSync(differentPdf, Buffer.from("%PDF-1.7\nDifferent content\n"));
    const mismatchStub = await runMailEnvelope(offlineCli, [
      "capture",
      "add",
      "--file",
      differentPdf,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4242",
    ]);
    expect(mismatchStub.exitCode, JSON.stringify(mismatchStub.result)).toBe(3);
    expect(mismatchStub.result.causeCode).toBe(
      "DOMAIN_COMPASS_CAPTURE_CONFLICT",
    );

    const feedSnapshotPath = join(
      outDir,
      "snapshots",
      "feed",
      `${String(newsFeedId.value)}.json`,
    );
    const feedSnapshot: unknown = JSON.parse(
      readFileSync(feedSnapshotPath, "utf8"),
    );
    expect(readRuleRecord(feedSnapshot, "fingerprint")).toBe(newsSha);
    expect(readRuleRecord(feedSnapshot, "locator")).toBe(expectedNewsLocator);

    const downloadPdf = join(root, "concert-program.pdf");
    writeFileSync(downloadPdf, Buffer.from("%PDF-1.7\nConcert program\n"));
    const resolvedDownload = await runMailEnvelope(offlineCli, [
      "capture",
      "add",
      "--file",
      downloadPdf,
      "--out-dir",
      outDir,
      "--stub-id",
      `download-${downloadUuid}`,
    ]);
    expect(
      resolvedDownload.exitCode,
      JSON.stringify(resolvedDownload.result),
    ).toBe(0);
    expect(readRuleRecord(resolvedDownload.result.data, "locator")).toBe(
      expectedDownloadLocator,
    );

    const openAfter = await runMailEnvelope(offlineCli, [
      "capture",
      "stubs",
      "--out-dir",
      outDir,
    ]);
    expect(openAfter.exitCode, JSON.stringify(openAfter.result)).toBe(0);
    const openAfterList = readRuleRecord(openAfter.result.data, "stubs");
    expect(Array.isArray(openAfterList) ? openAfterList.length : -1).toBe(0);

    const allAfter = await runMailEnvelope(offlineCli, [
      "capture",
      "stubs",
      "--out-dir",
      outDir,
      "--all",
    ]);
    expect(allAfter.exitCode, JSON.stringify(allAfter.result)).toBe(0);
    const allAfterList = readRuleRecord(allAfter.result.data, "stubs");
    expect(Array.isArray(allAfterList) ? allAfterList.length : -1).toBe(2);

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ready" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            makeHealthyMailMessage({
              sourceMessageId: mustParseMailValue(
                SourceMessageId.parse("gmail-1"),
              ),
              mailMessageId: mustParseMailValue(
                MailMessageId.parse("<mail-1@me1-mail01.in.jdlf.com.au>"),
              ),
              occurred: "2025-12-16T07:00:00.000Z",
              attachments: [],
            }),
          ],
          failures: [],
        }),
      downloadAttachment: () =>
        Promise.resolve({
          ok: false,
          failureKind: "systemic",
          causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
          reason: "Unused in stub merge test.",
        }),
    };

    const mailCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      mailSource: () => fakeSource,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    const mailExport = await exportMailWindow(mailCli, outDir, batchOut);
    expect(mailExport.exitCode, JSON.stringify(mailExport.result)).toBe(0);

    const rawMailBatch: unknown = JSON.parse(readFileSync(batchOut, "utf8"));
    const checkedMail = checkBatch(rawMailBatch, feedIngestionDeclarations);
    expect(checkedMail.ok, JSON.stringify(checkedMail)).toBe(true);
    if (!checkedMail.ok) return;
    expect(checkedMail.value.source).toBe("compass");
    expect(checkedMail.value.items).toHaveLength(3);

    const byLocator = new Map(
      checkedMail.value.items.map((item) => [item.locator, item]),
    );
    const mergedNews = byLocator.get(expectedNewsLocator);
    expect(mergedNews?.kind).toBe("feed-item");
    expect(mergedNews?.channel).toBe("mail");
    expect(mergedNews?.occurred).toBe("2025-12-16T08:00:00.000Z");

    const mergedDownload = byLocator.get(expectedDownloadLocator);
    expect(mergedDownload?.kind).toBe("mail-attachment");
    expect(mergedDownload?.channel).toBe("mail");
    expect(mergedDownload?.occurred).toBe("2025-12-16T08:30:00.000Z");
  });

  test("enforces half-open window bounds [effectiveSince, until) on merged resolved stubs and maxBatchItems cap", async () => {
    const root = createTempFolder("compass-33-stub-bounds-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const archive = buildIngestionArchive({ outDir });

    const boundCases: readonly {
      readonly stubId: string;
      readonly feedItemId: number;
      readonly occurred: string;
    }[] = [
      {
        stubId: "news-before",
        feedItemId: 5001,
        occurred: "2025-12-14T23:59:59.999Z",
      },
      {
        stubId: "news-start",
        feedItemId: 5002,
        occurred: "2025-12-15T00:00:00.000Z",
      },
      {
        stubId: "news-end-in",
        feedItemId: 5003,
        occurred: "2025-12-16T23:59:59.999Z",
      },
      {
        stubId: "news-at-until",
        feedItemId: 5004,
        occurred: "2025-12-17T00:00:00.000Z",
      },
    ];

    const seeded = await archive.storeMailBatch({
      mailItems: [],
      portalStubs: boundCases.map((entry) => ({
        stubId: mustParseMailValue(PortalStubId.parse(entry.stubId)),
        kind: "news-stub" as const,
        feedItemId: mustParseMailValue(FeedItemId.parse(entry.feedItemId)),
        feedLocator: independentFeedLocator(entry.feedItemId),
        title: `News ${String(entry.feedItemId)}`,
        occurred: entry.occurred,
        mailMessageId: mustParseMailValue(
          MailMessageId.parse(
            `<stub-${String(entry.feedItemId)}@me1-mail01.in.jdlf.com.au>`,
          ),
        ),
        schoolId: mustParseMailValue(SchoolId.parse("school-a.vic.edu.au")),
      })),
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2025-12-17T01:00:00.000Z",
    });
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true);

    const offlineCli = buildCli({
      configFolder: { ok: false, reason: "Offline." },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    for (const entry of boundCases) {
      const pdf = join(root, `${entry.stubId}.pdf`);
      writeFileSync(pdf, Buffer.from(`%PDF-1.7\n${entry.stubId}\n`));
      const added = await runMailEnvelope(offlineCli, [
        "capture",
        "add",
        "--file",
        pdf,
        "--out-dir",
        outDir,
        "--stub-id",
        entry.stubId,
      ]);
      expect(added.exitCode, JSON.stringify(added.result)).toBe(0);
    }

    const emptyMailSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ready" }),
      readWindow: () =>
        Promise.resolve({ ok: true, messages: [], failures: [] }),
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const batchOut = join(root, "bounds-batch.json");
    const mailCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-mail") },
      probeSession: unusedMailPortalProbe,
      mailSource: () => emptyMailSource,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    const exported = await exportMailWindow(mailCli, outDir, batchOut);
    expect(exported.exitCode, JSON.stringify(exported.result)).toBe(0);
    const checked = checkBatch(
      JSON.parse(readFileSync(batchOut, "utf8")),
      feedIngestionDeclarations,
    );
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.items.map((item) => item.locator).sort()).toEqual(
      [independentFeedLocator(5002), independentFeedLocator(5003)].sort(),
    );

    const cappedCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-capped") },
      probeSession: unusedMailPortalProbe,
      mailSource: () => emptyMailSource,
      maxBatchItems: 1,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });
    const cappedBatch = join(root, "capped-batch.json");
    const truncated = await exportMailWindow(cappedCli, outDir, cappedBatch);
    expect(truncated.exitCode, JSON.stringify(truncated.result)).toBe(3);
    expect(truncated.result.causeCode).toBe("DOMAIN_COMPASS_WINDOW_TRUNCATED");
    expect(existsSync(cappedBatch)).toBe(false);
  });
});
