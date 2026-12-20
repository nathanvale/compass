import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildFeedLocator } from "../src/feed/rules.ts";
import { buildIngestionArchive } from "../src/archive/ingestion-archive.ts";
import { readArchiveBlob } from "../src/archive/ingestion-archive-blob.ts";
import type { MailAttachmentKey } from "../src/mail/rules.ts";
import {
  ByteLimit,
  ContentFingerprint,
  MailMessageId,
} from "../src/mail/rules.ts";
import {
  buildMailAttachmentLocator,
  buildMailAttachmentSnapshotId,
  buildMailLocator,
} from "../src/mail/locator/rules.ts";
import { FeedItemId } from "../src/portal/rules.ts";
import { readMailAttachmentBlob } from "../src/commands/source-locator-adapter.ts";
import { mustParseMailValue } from "./support/mail-export-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];
const lockedFolders: string[] = [];
const runsAsRoot = process.getuid?.() === 0;

afterEach(() => {
  while (lockedFolders.length > 0) {
    const folder = lockedFolders.pop();
    if (folder !== undefined) chmodSync(folder, 0o700);
  }
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

const attachmentBytes = Buffer.from(
  "%PDF-1.4\n% synthetic excursion form for tests\n%%EOF\n",
  "utf8",
);
const mailMessageId = mustParseMailValue(
  MailMessageId.parse("<notice-1@mail.example.invalid>"),
);
const mimeKey: MailAttachmentKey = { kind: "mime", partId: "2" };

type SeededArchive = {
  readonly root: string;
  readonly archiveRoot: string;
  readonly locator: string;
  readonly blobPath: string;
  readonly snapshotPath: string;
  readonly sha256: string;
};

async function seedMailAttachmentArchive(
  suffix: string,
): Promise<SeededArchive> {
  const root = testFolder(`compass-attachment-blob-${suffix}-`);
  tempFolders.push(root);
  const archiveRoot = join(root, "archive");
  const archive = buildIngestionArchive({ outDir: archiveRoot });
  const staged = await archive.stageAttachmentDownload({
    maxBytes: mustParseMailValue(ByteLimit.parse(1024 * 1024)),
    downloadToPath: (stagingPath) => {
      writeFileSync(stagingPath, attachmentBytes);
      return Promise.resolve({ ok: true as const });
    },
  });
  if (!staged.ok) throw new Error("Failed staging the synthetic attachment.");
  const locator = buildMailAttachmentLocator(mailMessageId, mimeKey);
  const stored = await archive.storeMailBatch({
    mailItems: [
      {
        mailMessageId,
        locator: buildMailLocator(mailMessageId),
        occurred: "2026-12-10T09:00:00.000Z",
        from: "Example Sender <sender@mail.example.invalid>",
        subject: "Synthetic notice",
        bodyText: "Synthetic body text.",
        schoolId: null,
        attachments: [
          {
            key: mimeKey,
            locator,
            name: "excursion-form.pdf",
            contentType: "application/pdf",
            sizeBytes: staged.value.bytes,
            fingerprint: staged.value.fingerprint,
          },
        ],
      },
    ],
    portalStubs: [],
    deadLetters: [],
    resolvedKeys: [],
    recordedAt: "2026-12-10T09:30:00.000Z",
  });
  if (!stored.ok) throw new Error(stored.reason);
  const sha256 = createHash("sha256").update(attachmentBytes).digest("hex");
  return {
    root,
    archiveRoot,
    locator,
    blobPath: join(archiveRoot, "blobs", "sha256", sha256),
    snapshotPath: join(
      archiveRoot,
      "snapshots",
      "mail-attachment",
      `${buildMailAttachmentSnapshotId(mailMessageId, mimeKey)}.json`,
    ),
    sha256,
  };
}

function lockFolder(folder: string): void {
  chmodSync(folder, 0o000);
  lockedFolders.push(folder);
}

function rewriteSnapshot(
  seeded: SeededArchive,
  fields: Readonly<Record<string, unknown>>,
): void {
  const snapshot: unknown = JSON.parse(
    readFileSync(seeded.snapshotPath, "utf8"),
  );
  writeFileSync(
    seeded.snapshotPath,
    JSON.stringify({ ...Object(snapshot), ...fields }),
  );
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("readMailAttachmentBlob", () => {
  test("returns the verified blob path with a fingerprint equal to the file's SHA-256, size, name and content type", async () => {
    const seeded = await seedMailAttachmentArchive("found");

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.verifiedBlobPath).toBe(seeded.blobPath);
    expect(read.value.fingerprint).toBe(hashFile(read.value.verifiedBlobPath));
    expect(read.value.fingerprint).toBe(seeded.sha256);
    expect(read.value.sizeBytes).toBe(attachmentBytes.byteLength);
    expect(read.value.name).toBe("excursion-form.pdf");
    expect(read.value.contentType).toBe("application/pdf");
    expect(read.value.locator).toBe(seeded.locator);
  });

  test("readArchiveBlob returns the path it opened and hashed", async () => {
    const seeded = await seedMailAttachmentArchive("opened-path");

    const verified = await readArchiveBlob(
      seeded.archiveRoot,
      mustParseMailValue(ContentFingerprint.parse(seeded.sha256)),
      attachmentBytes.byteLength,
      false,
      { blobMaxBytes: 1024 * 1024, signal: undefined },
    );

    expect(verified).toEqual({
      ok: true,
      text: null,
      blobPath: seeded.blobPath,
    });
  });

  test("refuses a blob whose bytes were altered, keeping the same size", async () => {
    const seeded = await seedMailAttachmentArchive("altered");
    const altered = Buffer.from(attachmentBytes);
    altered[altered.byteLength - 2] = 0x21;
    writeFileSync(seeded.blobPath, altered);

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "blob-altered" });
    expect(read.ok ? "" : read.repair).toContain("rerun the mail export");
  });

  test("refuses a blob whose bytes grew after archiving", async () => {
    const seeded = await seedMailAttachmentArchive("grown");
    writeFileSync(
      seeded.blobPath,
      Buffer.concat([attachmentBytes, Buffer.from("extra")]),
    );

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "blob-altered" });
  });

  test("refuses an unknown mail-attachment locator as not found", async () => {
    const seeded = await seedMailAttachmentArchive("unknown");
    const otherMessage = mustParseMailValue(
      MailMessageId.parse("<notice-2@mail.example.invalid>"),
    );

    const read = await readMailAttachmentBlob({
      locator: buildMailAttachmentLocator(otherMessage, mimeKey),
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "not-found" });
  });

  test("refuses a locator that is not a mail attachment", async () => {
    const seeded = await seedMailAttachmentArchive("not-attachment");
    const otherLocators = [
      buildMailLocator(mailMessageId),
      buildFeedLocator(mustParseMailValue(FeedItemId.parse(8001))),
      "compass:attachment/v1.bguydc",
      "not a locator",
    ];

    for (const locator of otherLocators) {
      const read = await readMailAttachmentBlob({
        locator,
        archiveRoot: seeded.archiveRoot,
      });
      expect(read).toMatchObject({ ok: false, kind: "not-mail-attachment" });
    }
  });

  test("refuses a later locator version as version unknown", async () => {
    const seeded = await seedMailAttachmentArchive("version");

    const read = await readMailAttachmentBlob({
      locator: seeded.locator.replace("/v1.", "/v2."),
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "version-unknown" });
  });

  test("refuses a missing blob", async () => {
    const seeded = await seedMailAttachmentArchive("missing");
    unlinkSync(seeded.blobPath);

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "blob-missing" });
  });

  test("refuses a blob that is a symlink, even to identical bytes", async () => {
    const seeded = await seedMailAttachmentArchive("symlink");
    const outside = join(seeded.root, "outside.pdf");
    writeFileSync(outside, attachmentBytes);
    unlinkSync(seeded.blobPath);
    symlinkSync(outside, seeded.blobPath);

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "blob-unsafe" });
  });

  test("refuses a blob folder that escapes the archive root through a symlink", async () => {
    const seeded = await seedMailAttachmentArchive("folder-escape");
    const blobFolder = join(seeded.archiveRoot, "blobs", "sha256");
    const outsideFolder = join(seeded.root, "outside-blobs");
    renameSync(blobFolder, outsideFolder);
    symlinkSync(outsideFolder, blobFolder);

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "blob-unsafe" });
  });

  test("refuses a snapshot whose fingerprint is not a SHA-256", async () => {
    const seeded = await seedMailAttachmentArchive("snapshot-escape");
    const outsideFolder = join(seeded.root, "elsewhere");
    mkdirSync(outsideFolder);
    writeFileSync(join(outsideFolder, "payload.pdf"), attachmentBytes);
    const snapshot: unknown = JSON.parse(
      readFileSync(seeded.snapshotPath, "utf8"),
    );
    writeFileSync(
      seeded.snapshotPath,
      JSON.stringify({
        ...Object(snapshot),
        fingerprint: "../../../elsewhere/payload.pdf",
      }),
    );

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "snapshot-corrupt" });
  });

  test("refuses a snapshot that is not valid JSON as corrupt", async () => {
    const seeded = await seedMailAttachmentArchive("snapshot-json");
    writeFileSync(seeded.snapshotPath, "{");

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "snapshot-corrupt" });
    expect(read.ok ? "" : read.repair).toContain("remove the corrupt");
  });

  test("refuses a snapshot that is a symlink as corrupt", async () => {
    const seeded = await seedMailAttachmentArchive("snapshot-link");
    const outside = join(seeded.root, "outside-snapshot.json");
    renameSync(seeded.snapshotPath, outside);
    symlinkSync(outside, seeded.snapshotPath);

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "snapshot-corrupt" });
  });

  test("refuses a snapshot read with an aborted signal as unavailable", async () => {
    const seeded = await seedMailAttachmentArchive("snapshot-abort");
    const controller = new AbortController();
    controller.abort();

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
      signal: controller.signal,
    });

    expect(read).toMatchObject({ ok: false, kind: "unavailable" });
  });

  test("refuses a snapshot whose name holds a lone surrogate as corrupt", async () => {
    const seeded = await seedMailAttachmentArchive("lone-name");
    rewriteSnapshot(seeded, { name: "form-\ud800.pdf" });

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "snapshot-corrupt" });
  });

  test("refuses a snapshot whose content type holds a lone surrogate as corrupt", async () => {
    const seeded = await seedMailAttachmentArchive("lone-type");
    rewriteSnapshot(seeded, { contentType: "application/\udc00pdf" });

    const read = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: seeded.archiveRoot,
    });

    expect(read).toMatchObject({ ok: false, kind: "snapshot-corrupt" });
  });

  test.skipIf(runsAsRoot)(
    "refuses an unreadable snapshot folder as unreadable, naming the folder [skip: root ignores folder permissions]",
    async () => {
      const seeded = await seedMailAttachmentArchive("locked-snapshots");
      const snapshotFolder = join(
        seeded.archiveRoot,
        "snapshots",
        "mail-attachment",
      );
      lockFolder(snapshotFolder);

      const read = await readMailAttachmentBlob({
        locator: seeded.locator,
        archiveRoot: seeded.archiveRoot,
      });

      expect(read).toMatchObject({ ok: false, kind: "unreadable" });
      expect(read.ok ? "" : read.repair).toContain(snapshotFolder);
    },
  );

  test.skipIf(runsAsRoot)(
    "refuses an unreadable archive root as unreadable, naming the root [skip: root ignores folder permissions]",
    async () => {
      const seeded = await seedMailAttachmentArchive("locked-root");
      lockFolder(seeded.archiveRoot);

      const read = await readMailAttachmentBlob({
        locator: seeded.locator,
        archiveRoot: seeded.archiveRoot,
      });

      expect(read).toMatchObject({ ok: false, kind: "unreadable" });
      expect(read.ok ? "" : read.repair).toContain(seeded.archiveRoot);
    },
  );

  test.skipIf(runsAsRoot)(
    "refuses an unreadable blob folder as unreadable, naming the folder [skip: root ignores folder permissions]",
    async () => {
      const seeded = await seedMailAttachmentArchive("locked-blobs");
      const blobFolder = join(seeded.archiveRoot, "blobs", "sha256");
      lockFolder(blobFolder);

      const read = await readMailAttachmentBlob({
        locator: seeded.locator,
        archiveRoot: seeded.archiveRoot,
      });

      expect(read).toMatchObject({ ok: false, kind: "unreadable" });
      expect(read.ok ? "" : read.repair).toContain(blobFolder);
    },
  );

  test("refuses an archive root that is not a usable folder", async () => {
    const seeded = await seedMailAttachmentArchive("bad-root");

    const blank = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: "   ",
    });
    const missing = await readMailAttachmentBlob({
      locator: seeded.locator,
      archiveRoot: join(seeded.root, "absent"),
    });

    expect(blank).toMatchObject({ ok: false, kind: "unavailable" });
    expect(missing).toMatchObject({ ok: false, kind: "not-found" });
  });
});
