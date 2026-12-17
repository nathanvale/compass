import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildFeedLocator } from "../src/feed/rules.ts";
import { buildIngestionArchive } from "../src/archive/ingestion-archive.ts";
import {
  readArchiveFingerprint,
  readArchiveJson,
  storeArchivePayload,
} from "../src/archive/ingestion-archive-store.ts";
import {
  ByteLimit,
  ContentFingerprint,
  MailMessageId,
  PortalStubId,
  SchoolId,
} from "../src/mail/rules.ts";
import {
  buildMailAttachmentLocator,
  buildMailAttachmentSnapshotId,
  buildMailLocator,
} from "../src/mail/locator/rules.ts";
import { FeedItemId } from "../src/portal/rules.ts";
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

describe("IngestionArchive validation hardening", () => {
  test("rejects missing or unsupported version in dead-letter.json and portal-stubs.json", async () => {
    const root = createTempFolder("compass-31-version-");
    const outDir = join(root, "archive");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const archive = buildIngestionArchive({ outDir });

    writeFileSync(
      join(outDir, "dead-letter.json"),
      JSON.stringify({ version: 2, entries: [] }),
      { mode: 0o600 },
    );
    const badDlqVersion = await archive.listDeadLetters();
    expect(badDlqVersion.ok, JSON.stringify(badDlqVersion)).toBe(false);

    writeFileSync(
      join(outDir, "dead-letter.json"),
      JSON.stringify({ entries: [] }),
      { mode: 0o600 },
    );
    const missingDlqVersion = await archive.listDeadLetters();
    expect(missingDlqVersion.ok, JSON.stringify(missingDlqVersion)).toBe(false);

    rmSync(join(outDir, "dead-letter.json"));
    writeFileSync(
      join(outDir, "portal-stubs.json"),
      JSON.stringify({ version: 2, stubs: [] }),
      { mode: 0o600 },
    );
    const badStubVersion = await archive.checkArchiveState();
    expect(badStubVersion.ok, JSON.stringify(badStubVersion)).toBe(false);

    writeFileSync(
      join(outDir, "portal-stubs.json"),
      JSON.stringify({ stubs: [] }),
      { mode: 0o600 },
    );
    const missingStubVersion = await archive.checkArchiveState();
    expect(missingStubVersion.ok, JSON.stringify(missingStubVersion)).toBe(
      false,
    );
  });

  test("refuses to publish portal-stubs.json exceeding maxArchiveJsonBytes and keeps prior index intact", async () => {
    const root = createTempFolder("compass-31-max-json-");
    const outDir = join(root, "archive");
    const archive = buildIngestionArchive({ outDir });
    const mailMessageId = mustParse(
      MailMessageId.parse("<max-json@me1-mail01.in.jdlf.com.au>"),
    );
    const schoolId = mustParse(SchoolId.parse("school-a.vic.edu.au"));
    const feedItemId = mustParse(FeedItemId.parse(1));

    const initial = await archive.storeMailBatch({
      mailItems: [],
      portalStubs: [
        {
          stubId: mustParse(PortalStubId.parse("news-1")),
          kind: "news-stub",
          feedItemId,
          feedLocator: buildFeedLocator(feedItemId),
          title: "Initial stub",
          occurred: "2025-12-16T08:00:00.000Z",
          mailMessageId,
          schoolId,
        },
      ],
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2025-12-16T08:05:00.000Z",
    });
    expect(initial.ok, JSON.stringify(initial)).toBe(true);
    const stubsPath = join(outDir, "portal-stubs.json");
    const priorContent = readFileSync(stubsPath, "utf8");

    const hugeTitle = "x".repeat(11 * 1024 * 1024);
    const oversized = await archive.storeMailBatch({
      mailItems: [],
      portalStubs: [
        {
          stubId: mustParse(PortalStubId.parse("news-2")),
          kind: "news-stub",
          feedItemId: mustParse(FeedItemId.parse(2)),
          feedLocator: buildFeedLocator(mustParse(FeedItemId.parse(2))),
          title: hugeTitle,
          occurred: "2025-12-16T08:00:00.000Z",
          mailMessageId,
          schoolId,
        },
      ],
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2025-12-16T08:06:00.000Z",
    });
    expect(oversized.ok, JSON.stringify(oversized)).toBe(false);
    expect(readFileSync(stubsPath, "utf8")).toBe(priorContent);
  });

  test("hasArchivedAttachment refuses symlinked snapshot and blob ancestor directories without creating folders", async () => {
    const root = createTempFolder("compass-31-claim-symlink-");
    const outDir = join(root, "archive");
    const outsideSnaps = join(root, "outside-snaps");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    mkdirSync(outsideSnaps, { recursive: true, mode: 0o700 });
    symlinkSync(outsideSnaps, join(outDir, "snapshots"));

    const archive = buildIngestionArchive({ outDir });
    const mailMessageId = mustParse(
      MailMessageId.parse("<claim-sym@me1-mail01.in.jdlf.com.au>"),
    );
    const key = { kind: "mime", partId: "2" } as const;
    const snapSymResult = await archive.hasArchivedAttachment(
      mailMessageId,
      key,
    );
    expect(snapSymResult.ok, JSON.stringify(snapSymResult)).toBe(false);

    const outDir2 = join(root, "archive-2");
    const outsideBlobs = join(root, "outside-blobs");
    mkdirSync(join(outDir2, "snapshots", "mail-attachment"), {
      recursive: true,
      mode: 0o700,
    });
    mkdirSync(outsideBlobs, { recursive: true, mode: 0o700 });
    symlinkSync(outsideBlobs, join(outDir2, "blobs"));
    const dummySha = createHash("sha256").update("hello").digest("hex");
    const snapPath = join(
      outDir2,
      "snapshots",
      "mail-attachment",
      `${buildMailAttachmentSnapshotId(mailMessageId, key)}.json`,
    );
    writeFileSync(
      snapPath,
      JSON.stringify({
        version: 1,
        kind: "mail-attachment",
        locator: buildMailAttachmentLocator(mailMessageId, key),
        parentLocator: buildMailLocator(mailMessageId),
        mailMessageId: mailMessageId.value,
        attachmentKey: key,
        name: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 5,
        fingerprint: dummySha,
        occurred: "2025-12-16T08:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    const archive2 = buildIngestionArchive({ outDir: outDir2 });
    const blobSymResult = await archive2.hasArchivedAttachment(
      mailMessageId,
      key,
    );
    expect(blobSymResult.ok, JSON.stringify(blobSymResult)).toBe(false);
  });

  test("hasArchivedAttachment refuses tampered or truncated existing CAS blob instead of returning archived true", async () => {
    const root = createTempFolder("compass-31-claim-corrupt-blob-");
    const outDir = join(root, "archive");
    const mailMessageId = mustParse(
      MailMessageId.parse("<claim-corrupt@me1-mail01.in.jdlf.com.au>"),
    );
    const key = { kind: "mime", partId: "2" } as const;
    const expectedPayload = Buffer.from("%PDF-1.7\nauthentic-bytes\n");
    const expectedSha = createHash("sha256")
      .update(expectedPayload)
      .digest("hex");

    mkdirSync(join(outDir, "snapshots", "mail-attachment"), {
      recursive: true,
      mode: 0o700,
    });
    mkdirSync(join(outDir, "blobs", "sha256"), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(
      join(
        outDir,
        "snapshots",
        "mail-attachment",
        `${buildMailAttachmentSnapshotId(mailMessageId, key)}.json`,
      ),
      JSON.stringify({
        version: 1,
        kind: "mail-attachment",
        locator: buildMailAttachmentLocator(mailMessageId, key),
        parentLocator: buildMailLocator(mailMessageId),
        mailMessageId: mailMessageId.value,
        attachmentKey: key,
        name: "authentic.pdf",
        contentType: "application/pdf",
        sizeBytes: expectedPayload.byteLength,
        fingerprint: expectedSha,
        occurred: "2025-12-16T08:00:00.000Z",
      }),
      { mode: 0o600 },
    );

    const blobPath = join(outDir, "blobs", "sha256", expectedSha);
    const archive = buildIngestionArchive({ outDir });

    writeFileSync(blobPath, Buffer.from("short"), { mode: 0o600 });
    const truncatedResult = await archive.hasArchivedAttachment(
      mailMessageId,
      key,
    );
    expect(truncatedResult.ok, JSON.stringify(truncatedResult)).toBe(false);

    const sameLengthTampered = Buffer.alloc(expectedPayload.byteLength, 0x58);
    writeFileSync(blobPath, sameLengthTampered, { mode: 0o600 });
    const tamperedResult = await archive.hasArchivedAttachment(
      mailMessageId,
      key,
    );
    expect(tamperedResult.ok, JSON.stringify(tamperedResult)).toBe(false);
  });

  test("stageAttachmentDownload refuses tampered or truncated existing CAS blob on EEXIST dedupe", async () => {
    const root = createTempFolder("compass-31-stage-corrupt-eexist-");
    const outDir = join(root, "archive");
    const authenticPayload = Buffer.from("%PDF-1.7\ndedupe-payload\n");
    const expectedSha = createHash("sha256")
      .update(authenticPayload)
      .digest("hex");
    const blobsDir = join(outDir, "blobs", "sha256");
    mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
    const blobPath = join(blobsDir, expectedSha);
    const archive = buildIngestionArchive({ outDir });
    const maxBytes = mustParse(ByteLimit.parse(1024 * 1024));

    writeFileSync(blobPath, Buffer.from("trunc"), { mode: 0o600 });
    const truncatedStage = await archive.stageAttachmentDownload({
      maxBytes,
      downloadToPath: (stagingPath) => {
        writeFileSync(stagingPath, authenticPayload, { mode: 0o600 });
        return Promise.resolve({ ok: true });
      },
    });
    expect(truncatedStage.ok, JSON.stringify(truncatedStage)).toBe(false);

    const sameLengthTampered = Buffer.alloc(authenticPayload.byteLength, 0x5a);
    writeFileSync(blobPath, sameLengthTampered, { mode: 0o600 });
    const tamperedStage = await archive.stageAttachmentDownload({
      maxBytes,
      downloadToPath: (stagingPath) => {
        writeFileSync(stagingPath, authenticPayload, { mode: 0o600 });
        return Promise.resolve({ ok: true });
      },
    });
    expect(tamperedStage.ok, JSON.stringify(tamperedStage)).toBe(false);
  });

  test("storeArchivePayload, readArchiveFingerprint, and readArchiveJson reject FIFOs without blocking", async () => {
    const root = createTempFolder("compass-33-fifo-");
    const outDir = join(root, "archive");
    const fifoPath = join(root, "staged.fifo");
    const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    expect(mkfifo.status).toBe(0);

    const jsonResult = await readArchiveJson(fifoPath, 1024);
    expect(jsonResult.kind).toBe("error");

    const fpResult = await readArchiveFingerprint(fifoPath, 1024);
    expect(fpResult.ok).toBe(false);

    const dummyFingerprint = mustParse(
      ContentFingerprint.parse("a".repeat(64)),
    );
    const storeResult = await storeArchivePayload({
      outDir,
      stagingPath: fifoPath,
      expectedBytes: 16,
      fingerprint: dummyFingerprint,
    });
    expect(storeResult.ok).toBe(false);
    if (!storeResult.ok) {
      expect(storeResult.reason).toContain("not a regular file");
    }
  });
});
