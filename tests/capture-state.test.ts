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
import { runInProcess } from "agent-cli-kernel";
import { buildCli } from "../src/commands.ts";
import { buildIngestionArchive } from "../src/archive/ingestion-archive.ts";
import { parseCaptureSnapshot } from "../src/archive/ingestion-archive-window.ts";
import type { MailSource } from "../src/mail/attachment.ts";
import {
  ContentFingerprint,
  MailMessageId,
  PortalStubId,
  SchoolId,
} from "../src/mail/rules.ts";
import { buildCaptureLocator } from "../src/mail/locator/rules.ts";
import { FeedItemId, readRuleRecord } from "../src/portal/rules.ts";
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

function expectStateUnavailable(res: {
  readonly exitCode: number;
  readonly result: { readonly causeCode: string };
}) {
  expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
  expect(res.result.causeCode).toBe("DOMAIN_COMPASS_STATE_UNAVAILABLE");
}

function runExportWindow(
  cli: ReturnType<typeof buildCli>,
  kind: "mail" | "capture",
  outDir: string,
  batchOut: string,
) {
  return runMailEnvelope(cli, [
    kind,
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

function runCaptureAdd(
  cli: ReturnType<typeof buildCli>,
  file: string,
  outDir: string,
  extra: readonly string[],
) {
  return runMailEnvelope(cli, [
    "capture",
    "add",
    "--file",
    file,
    "--out-dir",
    outDir,
    ...extra,
  ]);
}

function buildOfflineCli(stateDir: string) {
  return buildCli({
    configFolder: { ok: false, reason: "Offline." },
    stateFolder: { ok: true, value: stateDir },
    probeSession: unusedMailPortalProbe,
    clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
  });
}

function countBlobs(outDir: string): number {
  const blobsDir = join(outDir, "blobs", "sha256");
  return existsSync(blobsDir) ? readdirSync(blobsDir).length : 0;
}

async function pendingItems(
  cli: ReturnType<typeof buildCli>,
): Promise<readonly unknown[]> {
  const res = await runMailEnvelope(cli, ["pending"]);
  expect(res.exitCode, JSON.stringify(res.result)).toBe(0);
  const items = readRuleRecord(res.result.data, "unfinished");
  return Array.isArray(items) ? items.map((item: unknown) => item) : [];
}

async function seedNewsStub(
  outDir: string,
  title = "News: Term 4 Concert",
  stubId = "news-4242",
  feedItemId = 4242,
): Promise<void> {
  const archive = buildIngestionArchive({ outDir });
  const seeded = await archive.storeMailBatch({
    mailItems: [],
    portalStubs: [
      {
        stubId: mustParseMailValue(PortalStubId.parse(stubId)),
        kind: "news-stub",
        feedItemId: mustParseMailValue(FeedItemId.parse(feedItemId)),
        feedLocator: `compass:feed/v1.b${Buffer.from(String(feedItemId)).toString("hex")}`,
        title,
        occurred: "2025-12-16T08:00:00.000Z",
        mailMessageId: mustParseMailValue(
          MailMessageId.parse(`<${stubId}@me1-mail01.in.jdlf.com.au>`),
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
    const cli1 = buildOfflineCli(join(root1, "state"));
    expectStateUnavailable(
      await runCaptureAdd(cli1, pdfPath1, outDir1, ["--stub-id", "news-4242"]),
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
    const cli2 = buildOfflineCli(join(root2, "state"));
    expectStateUnavailable(
      await runCaptureAdd(cli2, pdfPath2, outDir2, ["--stub-id", "news-4242"]),
    );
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

    const cli = buildOfflineCli(join(root, "state"));

    const firstStub = await runCaptureAdd(cli, pdfPath, outDir, [
      "--stub-id",
      "news-4242",
    ]);
    expect(firstStub.exitCode, JSON.stringify(firstStub.result)).toBe(0);

    const firstStandalone = await runCaptureAdd(cli, standalonePath, outDir, [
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

    const corruptStubReplay = await runCaptureAdd(cli, pdfPath, outDir, [
      "--stub-id",
      "news-4242",
    ]);
    expectStateUnavailable(corruptStubReplay);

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

    expectStateUnavailable(
      await runExportWindow(
        mailCli,
        "mail",
        outDir,
        join(root, "mail-corrupt.json"),
      ),
    );

    writeFileSync(blobPath, pdfBytes, { mode: 0o600 });

    const feedSnapPath = join(outDir, "snapshots", "feed", "4242.json");
    const origFeedSnap = readFileSync(feedSnapPath, "utf8");
    writeFileSync(
      feedSnapPath,
      JSON.stringify({
        version: 1,
        kind: "feed-item",
        feedItemId: 4242,
        fingerprint: "0".repeat(64),
        sizeBytes: 1,
      }),
      { mode: 0o600 },
    );
    expectStateUnavailable(
      await runCaptureAdd(cli, pdfPath, outDir, ["--stub-id", "news-4242"]),
    );
    writeFileSync(feedSnapPath, origFeedSnap, { mode: 0o600 });

    const standaloneBlobPath = join(outDir, "blobs", "sha256", standaloneSha);
    rmSync(standaloneBlobPath);

    expectStateUnavailable(
      await runCaptureAdd(cli, standalonePath, outDir, [
        "--title",
        "Standalone Integrity",
        "--occurred",
        "2025-12-16T10:00:00.000Z",
      ]),
    );

    expectStateUnavailable(
      await runExportWindow(
        cli,
        "capture",
        outDir,
        join(root, "capture-missing.json"),
      ),
    );

    writeFileSync(standaloneBlobPath, standaloneBytes, { mode: 0o600 });

    const outsideBlobs = join(root, "outside-blobs");
    mkdirSync(outsideBlobs, { mode: 0o700 });
    writeFileSync(join(outsideBlobs, pdfSha), pdfBytes, { mode: 0o600 });
    rmSync(join(outDir, "blobs", "sha256"), { recursive: true, force: true });
    symlinkSync(outsideBlobs, join(outDir, "blobs", "sha256"));

    expectStateUnavailable(
      await runCaptureAdd(cli, pdfPath, outDir, ["--stub-id", "news-4242"]),
    );
  });

  test("P2-2 & P2-3: replays standalone capture across equivalent ISO timestamps and redacts news-stub title", async () => {
    const root = createTempFolder("compass-33-p2-");
    const outDir = join(root, "archive");
    const cli = buildOfflineCli(join(root, "state"));

    const pdfPath = join(root, "notes.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.7\nTimestamp equivalence\n"));

    const first = await runCaptureAdd(cli, pdfPath, outDir, [
      "--title",
      "Excursion Note",
      "--occurred",
      "2025-12-15T10:00:00Z",
    ]);
    expect(first.exitCode, JSON.stringify(first.result)).toBe(0);

    const replay = await runCaptureAdd(cli, pdfPath, outDir, [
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

    const stagedStub = await runCaptureAdd(cli, pdfPath, outDir2, [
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

    const midway = await runCaptureAdd(cli, pdfPath, outDir, [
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

    const items = await pendingItems(cli);
    expect(items.length).toBe(1);
    expect(readRuleRecord(items[0], "commandIdentity")).toBe(
      "compass.capture.add",
    );

    rmSync(join(outDir, "snapshots", "feed"), { recursive: true, force: true });
    await seedNewsStub(outDir, "News: Stub B", "news-4243", 4243);
    const pdfB = join(root, "stub-b.pdf");
    writeFileSync(pdfB, Buffer.from("%PDF-1.7\nStub B body\n"));
    const normalCli = buildOfflineCli(join(root, "state"));
    const blockedRan = await runInProcess(
      normalCli.contract,
      normalCli.setup,
    )([
      "capture",
      "add",
      "--file",
      pdfB,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-4243",
    ]);
    expect(blockedRan.kind).toBe("envelope");
    if (blockedRan.kind !== "envelope") return;
    expect(blockedRan.exitCode, JSON.stringify(blockedRan.envelope)).toBe(3);
    expect(blockedRan.envelope.result.causeCode).toBe(
      "DOMAIN_COMPASS_UNRESOLVED",
    );
    for (const text of [
      blockedRan.envelope.message,
      blockedRan.envelope.result.repairAction,
    ]) {
      expect(text).toContain("compass pending");
      expect(text).toContain("--out-dir");
      expect(text).not.toContain("Keychain");
    }

    expect((await pendingItems(normalCli)).length).toBe(1);

    const healed = await runCaptureAdd(normalCli, pdfPath, outDir, [
      "--stub-id",
      "news-4242",
    ]);
    expect(healed.exitCode, JSON.stringify(healed.result)).toBe(0);
    expect(readRuleRecord(healed.result.data, "stubId")).toBe("news-4242");
    expect((await pendingItems(normalCli)).length).toBe(0);
  });

  test("parseCaptureSnapshot rejects mismatched filename, invalid title, invalid recordedAt, or unsupported contentType", () => {
    const fp = mustParseMailValue(ContentFingerprint.parse("a".repeat(64)));
    const valid = {
      version: 1,
      kind: "captured-item",
      locator: buildCaptureLocator(fp),
      title: "Valid Title",
      occurred: "2025-12-16T10:00:00.000Z",
      contentType: "application/pdf",
      sizeBytes: 32,
      fingerprint: fp.value,
      recordedAt: "2025-12-17T09:00:00.000Z",
    };
    const okPath = `/archive/snapshots/capture/${fp.value}.json`;
    expect(parseCaptureSnapshot(valid, okPath).ok).toBe(true);
    expect(
      parseCaptureSnapshot(valid, "/archive/snapshots/capture/other.json").ok,
    ).toBe(false);
    for (const bad of [
      { ...valid, title: "" },
      { ...valid, title: "  Trim Me  " },
      { ...valid, title: "Bad\nTitle" },
      { ...valid, recordedAt: "not-a-date" },
      { ...valid, contentType: "text/html" },
    ]) {
      expect(parseCaptureSnapshot(bad, okPath).ok).toBe(false);
    }
  });
});
