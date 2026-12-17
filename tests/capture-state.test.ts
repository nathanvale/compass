import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildCli } from "../src/commands.ts";
import { buildIngestionArchive } from "../src/ingestion-archive.ts";
import type { MailSource } from "../src/mail-attachment.ts";
import { MailMessageId, PortalStubId, SchoolId } from "../src/mail-config.ts";
import { FeedItemId, readRuleRecord } from "../src/rules.ts";
import {
  defaultMailExportConfig,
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

function countBlobs(outDir: string): number {
  const blobsDir = join(outDir, "blobs", "sha256");
  return existsSync(blobsDir) ? readdirSync(blobsDir).length : 0;
}

async function seedNewsStub(
  outDir: string,
  title = "News: Term 4 Concert",
): Promise<void> {
  const archive = buildIngestionArchive({ outDir });
  const seeded = await archive.storeMailBatch({
    mailItems: [],
    portalStubs: [
      {
        stubId: mustParseMailValue(PortalStubId.parse("news-4242")),
        kind: "news-stub",
        feedItemId: mustParseMailValue(FeedItemId.parse(4242)),
        feedLocator: "compass:feed/v1.b34323432",
        title,
        occurred: "2025-12-16T08:00:00.000Z",
        mailMessageId: mustParseMailValue(
          MailMessageId.parse("<news-4242@me1-mail01.in.jdlf.com.au>"),
        ),
        schoolId: mustParseMailValue(SchoolId.parse("school-a.vic.edu.au")),
      },
    ],
    deadLetters: [],
    resolvedKeys: [],
    recordedAt: "2025-12-16T09:00:00.000Z",
  });
  expect(seeded.ok, JSON.stringify(seeded)).toBe(true);
}

describe("Capture pre-write refusal, replay integrity, and windowed integrity (P1-1, P1-2, P2-2, P2-3)", () => {
  test("P1-2: refuses symlinked snapshots/feed and directory at snapshots/feed/4242.json with zero CAS blobs written", async () => {
    const root1 = createTempFolder("compass-33-prewrite-symlink-");
    const outDir1 = join(root1, "archive");
    const outsideDir = join(root1, "outside");
    mkdirSync(outsideDir, { mode: 0o700 });
    await seedNewsStub(outDir1);
    mkdirSync(join(outDir1, "snapshots"), { recursive: true, mode: 0o700 });
    symlinkSync(outsideDir, join(outDir1, "snapshots", "feed"));

    const pdfPath1 = join(root1, "notice.pdf");
    writeFileSync(pdfPath1, Buffer.from("%PDF-1.7\nConcert notice\n"));

    const cli1 = buildCli({
      configFolder: { ok: false, reason: "Offline." },
      stateFolder: { ok: true, value: join(root1, "state") },
      probeSession: unusedMailPortalProbe,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    const symlinkRes = await runMailEnvelope(cli1, [
      "capture",
      "add",
      "--file",
      pdfPath1,
      "--out-dir",
      outDir1,
      "--stub-id",
      "news-4242",
    ]);
    expect(symlinkRes.exitCode, JSON.stringify(symlinkRes.result)).toBe(3);
    expect(symlinkRes.result.causeCode).toBe(
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    );
    expect(countBlobs(outDir1)).toBe(0);

    const root2 = createTempFolder("compass-33-prewrite-dir-");
    const outDir2 = join(root2, "archive");
    await seedNewsStub(outDir2);
    mkdirSync(join(outDir2, "snapshots", "feed", "4242.json"), {
      recursive: true,
      mode: 0o700,
    });

    const pdfPath2 = join(root2, "notice.pdf");
    writeFileSync(pdfPath2, Buffer.from("%PDF-1.7\nConcert notice 2\n"));

    const cli2 = buildCli({
      configFolder: { ok: false, reason: "Offline." },
      stateFolder: { ok: true, value: join(root2, "state") },
      probeSession: unusedMailPortalProbe,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    const dirRes = await runMailEnvelope(cli2, [
      "capture",
      "add",
      "--file",
      pdfPath2,
      "--out-dir",
      outDir2,
      "--stub-id",
      "news-4242",
    ]);
    expect(dirRes.exitCode, JSON.stringify(dirRes.result)).toBe(3);
    expect(dirRes.result.causeCode).toBe("DOMAIN_COMPASS_STATE_UNAVAILABLE");
    expect(countBlobs(outDir2)).toBe(0);
  });

  test("P1-1: refuses symlinked blobs/sha256, symlinked snapshots/feed, and deleted or corrupted CAS blobs on replay and windowed exports", async () => {
    const root = createTempFolder("compass-33-integrity-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    await seedNewsStub(outDir);

    const pdfPath = join(root, "concert.pdf");
    const pdfBytes = Buffer.from("%PDF-1.7\nConcert integrity test\n");
    writeFileSync(pdfPath, pdfBytes);
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");

    const standalonePath = join(root, "standalone.pdf");
    const standaloneBytes = Buffer.from(
      "%PDF-1.7\nStandalone integrity test\n",
    );
    writeFileSync(standalonePath, standaloneBytes);
    const standaloneSha = createHash("sha256")
      .update(standaloneBytes)
      .digest("hex");

    const cli = buildCli({
      configFolder: { ok: false, reason: "Offline." },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    const firstStub = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4242",
    ]);
    expect(firstStub.exitCode, JSON.stringify(firstStub.result)).toBe(0);

    const firstStandalone = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      standalonePath,
      "--out-dir",
      outDir,
      "--title",
      "Standalone Integrity",
      "--occurred",
      "2025-12-16T10:00:00Z",
    ]);
    expect(
      firstStandalone.exitCode,
      JSON.stringify(firstStandalone.result),
    ).toBe(0);

    const blobPath = join(outDir, "blobs", "sha256", pdfSha);
    writeFileSync(blobPath, Buffer.from("%PDF-1.7\nCORRUPTED\n"), {
      mode: 0o600,
    });

    const corruptStubReplay = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4242",
    ]);
    expect(
      corruptStubReplay.exitCode,
      JSON.stringify(corruptStubReplay.result),
    ).toBe(3);
    expect(corruptStubReplay.result.causeCode).toBe(
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    );

    const emptyMailSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({ ok: true, messages: [], failures: [] }),
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };
    const mailCli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state-mail") },
      probeSession: unusedMailPortalProbe,
      mailSource: () => emptyMailSource,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    const mailExportCorrupt = await runMailEnvelope(mailCli, [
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
      join(root, "mail-corrupt.json"),
    ]);
    expect(
      mailExportCorrupt.exitCode,
      JSON.stringify(mailExportCorrupt.result),
    ).toBe(3);
    expect(mailExportCorrupt.result.causeCode).toBe(
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    );

    writeFileSync(blobPath, pdfBytes, { mode: 0o600 });

    const standaloneBlobPath = join(outDir, "blobs", "sha256", standaloneSha);
    rmSync(standaloneBlobPath);

    const missingStandaloneReplay = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      standalonePath,
      "--out-dir",
      outDir,
      "--title",
      "Standalone Integrity",
      "--occurred",
      "2025-12-16T10:00:00.000Z",
    ]);
    expect(
      missingStandaloneReplay.exitCode,
      JSON.stringify(missingStandaloneReplay.result),
    ).toBe(3);
    expect(missingStandaloneReplay.result.causeCode).toBe(
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    );

    const captureExportMissing = await runMailEnvelope(cli, [
      "capture",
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
      join(root, "capture-missing.json"),
    ]);
    expect(
      captureExportMissing.exitCode,
      JSON.stringify(captureExportMissing.result),
    ).toBe(3);
    expect(captureExportMissing.result.causeCode).toBe(
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    );

    writeFileSync(standaloneBlobPath, standaloneBytes, { mode: 0o600 });

    const outsideBlobs = join(root, "outside-blobs");
    mkdirSync(outsideBlobs, { mode: 0o700 });
    writeFileSync(join(outsideBlobs, pdfSha), pdfBytes, { mode: 0o600 });
    rmSync(join(outDir, "blobs", "sha256"), { recursive: true, force: true });
    symlinkSync(outsideBlobs, join(outDir, "blobs", "sha256"));

    const symlinkBlobsReplay = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4242",
    ]);
    expect(
      symlinkBlobsReplay.exitCode,
      JSON.stringify(symlinkBlobsReplay.result),
    ).toBe(3);
    expect(symlinkBlobsReplay.result.causeCode).toBe(
      "DOMAIN_COMPASS_STATE_UNAVAILABLE",
    );
  });

  test("P2-2 & P2-3: replays standalone capture across equivalent ISO timestamps and redacts news-stub title", async () => {
    const root = createTempFolder("compass-33-p2-");
    const outDir = join(root, "archive");
    const cli = buildCli({
      configFolder: { ok: false, reason: "Offline." },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    });

    const pdfPath = join(root, "notes.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.7\nTimestamp equivalence\n"));

    const first = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir,
      "--title",
      "Excursion Note",
      "--occurred",
      "2025-12-15T10:00:00Z",
    ]);
    expect(first.exitCode, JSON.stringify(first.result)).toBe(0);

    const replay = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir,
      "--title",
      "Excursion Note",
      "--occurred",
      "2025-12-15T10:00:00.000Z",
    ]);
    expect(replay.exitCode, JSON.stringify(replay.result)).toBe(0);
    expect(replay.result.causeCode).toBe("SUCCESS_UNCHANGED");
    expect(replay.result.transactionState).toBe("unchanged");
    expect(replay.result.effects.completed).toEqual([]);
    expect(replay.result.effects.remaining).toEqual([]);
    expect(replay.result.effects.uncertain).toEqual([]);
    expect(readRuleRecord(replay.result.data, "status")).toBe(
      "already-present",
    );

    const outDir2 = join(root, "archive-redact");
    await seedNewsStub(outDir2, "News: Term 4 Concert");
    const stubsFile = join(outDir2, "portal-stubs.json");
    const rawStubs = readFileSync(stubsFile, "utf8").replace(
      "News: Term 4 Concert",
      "News: https://example-vic.compass.education/AccessNewsItem.aspx?newsItemId=4242&accessToken=SECRET_TOKEN_99",
    );
    writeFileSync(stubsFile, rawStubs, { mode: 0o600 });

    const stagedStub = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir2,
      "--stub-id",
      "news-4242",
    ]);
    expect(stagedStub.exitCode, JSON.stringify(stagedStub.result)).toBe(0);
    const snapText = readFileSync(
      join(outDir2, "snapshots", "feed", "4242.json"),
      "utf8",
    );
    expect(snapText).not.toContain("SECRET_TOKEN_99");
  });

  test("P0-1: mid-way failure after CAS blob write returns exitCode 3 with truthful effects and inspectable compass pending entry", async () => {
    const root = createTempFolder("compass-33-midway-");
    const outDir = join(root, "archive");
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { mode: 0o700 });
    await seedNewsStub(outDir);

    const pdfPath = join(root, "concert.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.7\nMidway fault test\n"));

    const cli = buildCli({
      configFolder: { ok: false, reason: "Offline." },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
      buildArchive: (archiveOptions) => {
        const real = buildIngestionArchive(archiveOptions);
        return {
          ...real,
          stageCapture: (input, hooks) =>
            real.stageCapture(
              input,
              hooks === undefined
                ? undefined
                : {
                    ...hooks,
                    writeBlob: async (operation) => {
                      const result = await hooks.writeBlob(operation);
                      mkdirSync(join(archiveOptions.outDir, "snapshots"), {
                        recursive: true,
                        mode: 0o700,
                      });
                      symlinkSync(
                        outsideDir,
                        join(archiveOptions.outDir, "snapshots", "feed"),
                      );
                      return result;
                    },
                  },
            ),
        };
      },
    });

    const midway = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4242",
    ]);
    expect(midway.exitCode, JSON.stringify(midway.result)).toBe(3);
    expect(midway.result.causeCode).toBe("DOMAIN_COMPASS_PARTIAL_DOWNLOAD");
    expect(midway.result.transactionState).toBe("unknown");
    expect(midway.result.effects.completed).toEqual(["archive.blob.write"]);
    expect(midway.result.effects.uncertain).toEqual(["archive.commit"]);
    expect(midway.result.effects.remaining).toEqual([]);
    expect(countBlobs(outDir)).toBe(1);

    const pending = await runMailEnvelope(cli, ["pending"]);
    expect(pending.exitCode, JSON.stringify(pending.result)).toBe(0);
    const items = readRuleRecord(pending.result.data, "unfinished");
    expect(Array.isArray(items) ? items.length : -1).toBe(1);
    const firstPending: unknown = Array.isArray(items) ? items[0] : undefined;
    expect(readRuleRecord(firstPending, "commandIdentity")).toBe(
      "compass.capture.add",
    );
  });
});
