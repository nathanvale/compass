import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { readCapturePayload } from "../src/capture/payload.ts";
import { buildCli } from "../src/commands.ts";
import { IsoTimestamp } from "../src/feed/rules.ts";
import { buildIngestionArchive } from "../src/archive/ingestion-archive.ts";
import { MailMessageId, PortalStubId, SchoolId } from "../src/mail/rules.ts";
import {
  buildMailAttachmentSnapshotId,
  buildMailLocator,
} from "../src/mail/locator/rules.ts";
import { FeedItemId } from "../src/portal/rules.ts";
import {
  mustParseMailValue,
  runMailEnvelope,
  unusedMailPortalProbe,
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

function buildOfflineCli(stateDir: string) {
  return buildCli({
    configFolder: { ok: false, reason: "Offline." },
    stateFolder: { ok: true, value: stateDir },
    probeSession: unusedMailPortalProbe,
    clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
  });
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

function expectStateUnavailable(res: {
  readonly exitCode: number;
  readonly result: { readonly causeCode: string };
}) {
  expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
  expect(res.result.causeCode).toBe("DOMAIN_COMPASS_STATE_UNAVAILABLE");
}

function countBlobs(outDir: string): number {
  const blobsDir = join(outDir, "blobs", "sha256");
  return existsSync(blobsDir) ? readdirSync(blobsDir).length : 0;
}

function readJsonObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected JSON object in snapshot.");
  }
  return Object.fromEntries(Object.entries(parsed));
}

describe("Capture refusal formatting, batch-out permissions, and snapshot hardening", () => {
  test("appends dedicated Repair line even when standalone title contains Repair:", async () => {
    const root = createTempFolder("compass-33-repair-title-");
    const outDir = join(root, "archive");
    const cli = buildOfflineCli(join(root, "state"));
    const pdfPath = join(root, "workshop.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.7\nBike workshop\n"));

    const first = await runCaptureAdd(cli, pdfPath, outDir, [
      "--title",
      "Bike Repair: Workshop Notes",
      "--occurred",
      "2025-12-16T10:00:00Z",
    ]);
    expect(first.exitCode, JSON.stringify(first.result)).toBe(0);

    const conflict = await runInProcess(
      cli.contract,
      cli.setup,
    )([
      "capture",
      "add",
      "--file",
      pdfPath,
      "--out-dir",
      outDir,
      "--title",
      "Different Title",
      "--occurred",
      "2025-12-16T10:00:00Z",
    ]);
    expect(conflict.kind).toBe("envelope");
    if (conflict.kind !== "envelope") return;
    expect(conflict.exitCode, JSON.stringify(conflict.envelope)).toBe(3);
    expect(conflict.envelope.result.causeCode).toBe(
      "DOMAIN_COMPASS_CAPTURE_CONFLICT",
    );
    expect(conflict.envelope.message).toContain("Bike Repair: Workshop Notes");
    expect(conflict.envelope.message).toMatch(
      /^\s*Repair:\s*Inspect snapshots\/capture\//m,
    );
  });

  test("returns batch-out repair guidance when --batch-out parent directory is not writable", async () => {
    const root = createTempFolder("compass-33-batch-ro-");
    const outDir = join(root, "archive");
    const roDir = join(root, "readonly-batch");
    mkdirSync(roDir, { mode: 0o700 });
    const cli = buildOfflineCli(join(root, "state"));

    chmodSync(roDir, 0o500);
    try {
      const ran = await runInProcess(
        cli.contract,
        cli.setup,
      )([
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
        join(roDir, "batch.json"),
      ]);
      expect(ran.kind).toBe("envelope");
      if (ran.kind !== "envelope") return;
      expect(ran.exitCode, JSON.stringify(ran.envelope)).toBe(3);
      expect(ran.envelope.result.causeCode).toBe(
        "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      );
      expect(ran.envelope.message).toContain("--batch-out");
      expect(ran.envelope.message).toContain("writable");
      expect(ran.envelope.message).not.toContain("snapshot integrity");
    } finally {
      chmodSync(roDir, 0o700);
    }
  });

  test("stageCapture validates standalone snapshot before writing any CAS blob or snapshot", async () => {
    const root = createTempFolder("compass-33-standalone-validate-");
    const outDir = join(root, "archive");
    const pdfPath = join(root, "doc.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.7\nValidate before write\n"));
    const payload = await readCapturePayload({ path: pdfPath });
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;

    const archive = buildIngestionArchive({ outDir });
    const occurred = mustParseMailValue(
      IsoTimestamp.parse("2025-12-16T10:00:00.000Z"),
    );

    const badTitle = await archive.stageCapture({
      kind: "standalone",
      title: "Bad\nTitle",
      occurred,
      payload: payload.value,
      recordedAt: "2025-12-17T09:00:00.000Z",
    });
    expect(badTitle.ok).toBe(false);
    expect(countBlobs(outDir)).toBe(0);
    expect(existsSync(join(outDir, "snapshots", "capture"))).toBe(false);

    const badRecordedAt = await archive.stageCapture({
      kind: "standalone",
      title: "Valid Title",
      occurred,
      payload: payload.value,
      recordedAt: "not-a-timestamp",
    });
    expect(badRecordedAt.ok).toBe(false);
    expect(countBlobs(outDir)).toBe(0);
    expect(existsSync(join(outDir, "snapshots", "capture"))).toBe(false);
  });

  test("refuses tampered locator or invalid contentType in resolved news-stub and portal-download snapshots", async () => {
    const root = createTempFolder("compass-33-tampered-stub-snap-");
    const outDir = join(root, "archive");
    const cli = buildOfflineCli(join(root, "state"));

    const mailMessageId = mustParseMailValue(
      MailMessageId.parse("<dl-stub@me1-mail01.in.jdlf.com.au>"),
    );
    const downloadUuid = "11111111-2222-3333-4444-555555555555";
    const archive = buildIngestionArchive({ outDir });
    const seeded = await archive.storeMailBatch({
      mailItems: [],
      portalStubs: [
        {
          stubId: mustParseMailValue(PortalStubId.parse("news-4242")),
          kind: "news-stub",
          feedItemId: mustParseMailValue(FeedItemId.parse(4242)),
          feedLocator: "compass:feed/v1.b34323432",
          title: "News: Concert",
          occurred: "2025-12-16T08:00:00.000Z",
          mailMessageId: mustParseMailValue(
            MailMessageId.parse("<news-4242@me1-mail01.in.jdlf.com.au>"),
          ),
          schoolId: mustParseMailValue(SchoolId.parse("school-a.vic.edu.au")),
        },
        {
          stubId: mustParseMailValue(PortalStubId.parse("dl-1")),
          kind: "portal-download",
          downloadUuid,
          name: "Excursion.pdf",
          parentMailLocator: buildMailLocator(mailMessageId),
          occurred: "2025-12-16T08:30:00.000Z",
          mailMessageId,
        },
      ],
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2025-12-16T09:00:00.000Z",
    });
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true);

    const newsPdf = join(root, "news.pdf");
    writeFileSync(newsPdf, Buffer.from("%PDF-1.7\nNews body\n"));
    const dlPdf = join(root, "dl.pdf");
    writeFileSync(dlPdf, Buffer.from("%PDF-1.7\nDownload body\n"));

    const stagedNews = await runCaptureAdd(cli, newsPdf, outDir, [
      "--stub-id",
      "news-4242",
    ]);
    expect(stagedNews.exitCode, JSON.stringify(stagedNews.result)).toBe(0);
    const stagedDl = await runCaptureAdd(cli, dlPdf, outDir, [
      "--stub-id",
      "dl-1",
    ]);
    expect(stagedDl.exitCode, JSON.stringify(stagedDl.result)).toBe(0);

    const feedSnapPath = join(outDir, "snapshots", "feed", "4242.json");
    const origFeedSnap = readFileSync(feedSnapPath, "utf8");
    const parsedFeed = readJsonObject(origFeedSnap);
    for (const mutated of [
      { ...parsedFeed, locator: "compass:feed/v1.tampered" },
      { ...parsedFeed, contentType: "" },
      { ...parsedFeed, contentType: "text/html" },
    ]) {
      writeFileSync(feedSnapPath, JSON.stringify(mutated), { mode: 0o600 });
      expectStateUnavailable(
        await runCaptureAdd(cli, newsPdf, outDir, ["--stub-id", "news-4242"]),
      );
    }
    writeFileSync(feedSnapPath, origFeedSnap, { mode: 0o600 });

    const attSnapName = `${buildMailAttachmentSnapshotId(mailMessageId, {
      kind: "portal-download",
      downloadUuid,
    })}.json`;
    const attSnapPath = join(
      outDir,
      "snapshots",
      "mail-attachment",
      attSnapName,
    );
    const origAttSnap = readFileSync(attSnapPath, "utf8");
    const parsedAtt = readJsonObject(origAttSnap);
    for (const mutated of [
      { ...parsedAtt, locator: "compass:mail/attachment/v1.tampered" },
      { ...parsedAtt, contentType: "" },
      { ...parsedAtt, contentType: "text/html" },
    ]) {
      writeFileSync(attSnapPath, JSON.stringify(mutated), { mode: 0o600 });
      expectStateUnavailable(
        await runCaptureAdd(cli, dlPdf, outDir, ["--stub-id", "dl-1"]),
      );
    }
    writeFileSync(attSnapPath, origAttSnap, { mode: 0o600 });
  });
});
