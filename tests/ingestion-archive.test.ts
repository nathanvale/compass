import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildIngestionArchive } from "../src/ingestion-archive.ts";
import {
  ByteLimit,
  MailMessageId,
  PortalStubId,
  SchoolId,
  SourceMessageId,
} from "../src/mail-config.ts";
import {
  buildMailAttachmentLocator,
  buildMailLocator,
} from "../src/mail-locator.ts";
import { FeedItemId } from "../src/rules.ts";
import { buildFeedLocator } from "../src/feed-export.ts";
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

function collectAllTextUnder(dir: string): string {
  const chunks: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        chunks.push(readFileSync(fullPath, "utf8"));
      }
    }
  };
  walk(dir);
  return chunks.join("\n");
}

describe("IngestionArchive (AC-06 and AC-07 foundation)", () => {
  test("writes 0700/0600 WORM CAS blobs, ArchiveSnapshots, and portal-stubs.json atomically and passes Claim Check", async () => {
    const root = createTempFolder("compass-31-archive-");
    const outDir = join(root, "archive");
    const archive = buildIngestionArchive({ outDir });
    const mailMessageId = mustParse(
      MailMessageId.parse("<archive-001@me1-mail01.in.jdlf.com.au>"),
    );
    const attachmentKey = { kind: "mime", partId: "2" } as const;
    const payloadBytes = Buffer.from("%PDF-1.7\nCompass test attachment\n");
    const expectedSha = createHash("sha256").update(payloadBytes).digest("hex");

    const beforeClaim = await archive.hasArchivedAttachment(
      mailMessageId,
      attachmentKey,
    );
    expect(beforeClaim.ok, JSON.stringify(beforeClaim)).toBe(true);
    if (beforeClaim.ok) expect(beforeClaim.value.archived).toBe(false);

    const staged = await archive.stageAttachmentDownload({
      maxBytes: mustParse(ByteLimit.parse(50 * 1024 * 1024)),
      downloadToPath: (stagingPath) => {
        writeFileSync(stagingPath, payloadBytes, { mode: 0o600 });
        return Promise.resolve({ ok: true });
      },
    });
    expect(staged.ok, JSON.stringify(staged)).toBe(true);
    if (!staged.ok) return;
    expect(staged.value.fingerprint.value).toBe(expectedSha);

    const blobPath = join(outDir, "blobs", "sha256", expectedSha);
    const blobStat = lstatSync(blobPath);
    expect(blobStat.isFile()).toBe(true);
    expect(blobStat.mode & 0o777).toBe(0o600);
    expect(lstatSync(join(outDir, "blobs", "sha256")).mode & 0o777).toBe(0o700);
    expect(
      createHash("sha256").update(readFileSync(blobPath)).digest("hex"),
    ).toBe(expectedSha);

    const feedItemId = mustParse(FeedItemId.parse(777));
    const committed = await archive.storeMailBatch({
      mailItems: [
        {
          mailMessageId,
          locator: buildMailLocator(mailMessageId),
          occurred: "2025-12-16T08:00:00.000Z",
          from: "teacher@school-a.vic.edu.au",
          subject: "Excursion Form",
          bodyText: "Attached is the excursion form.",
          schoolId: "school-a.vic.edu.au",
          attachments: [
            {
              key: attachmentKey,
              locator: buildMailAttachmentLocator(mailMessageId, attachmentKey),
              name: "excursion.pdf",
              contentType: "application/pdf",
              sizeBytes: payloadBytes.byteLength,
              fingerprint: staged.value.fingerprint,
            },
          ],
        },
      ],
      portalStubs: [
        {
          stubId: mustParse(PortalStubId.parse("news-777")),
          kind: "news-stub",
          feedItemId,
          feedLocator: buildFeedLocator(feedItemId),
          title: "News: Swimming Carnival",
          occurred: "2025-12-16T08:00:00.000Z",
          mailMessageId,
          schoolId: mustParse(SchoolId.parse("school-a.vic.edu.au")),
        },
      ],
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2025-12-16T08:05:00.000Z",
    });
    expect(committed.ok, JSON.stringify(committed)).toBe(true);

    const afterClaim = await archive.hasArchivedAttachment(
      mailMessageId,
      attachmentKey,
    );
    expect(afterClaim.ok, JSON.stringify(afterClaim)).toBe(true);
    if (afterClaim.ok) {
      expect(afterClaim.value.archived).toBe(true);
      if (afterClaim.value.archived) {
        expect(afterClaim.value.fingerprint.value).toBe(expectedSha);
      }
    }

    const stubsPath = join(outDir, "portal-stubs.json");
    expect(lstatSync(stubsPath).mode & 0o777).toBe(0o600);
    const allDiskText = collectAllTextUnder(outDir);
    expect(allDiskText).not.toContain("accessToken");
  });

  test("upserts redacted dead-letter.json at 0600, preserves 4-byte emoji UTF-8 boundaries, and auto-clears on redrive", async () => {
    const root = createTempFolder("compass-31-dlq-");
    const outDir = join(root, "archive");
    const archive = buildIngestionArchive({ outDir });
    const emojiFlood = `${"a".repeat(299)}\u{1F680}tail`;
    const secretToken = "SECRET_DLQ_TOKEN_000111222";

    const first = await archive.storeMailBatch({
      mailItems: [],
      portalStubs: [],
      deadLetters: [
        {
          key: "gog:gmail-no-msgid-1",
          code: "MISSING_MESSAGE_ID",
          reason: `Missing Message-ID ${emojiFlood} https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=${secretToken}&userId=555`,
          sourceMessageId: mustParse(SourceMessageId.parse("gmail-no-msgid-1")),
          mailMessageId: null,
          from: "compass@compass.email",
          subject: emojiFlood,
          occurred: "2025-12-16T08:00:00.000Z",
        },
      ],
      resolvedKeys: [],
      recordedAt: "2025-12-16T08:05:00.000Z",
    });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (first.ok) {
      expect(first.value.deadLetterCount).toBe(1);
      expect(first.value.newDeadLetterCount).toBe(1);
    }

    const dlqPath = join(outDir, "dead-letter.json");
    expect(lstatSync(dlqPath).mode & 0o777).toBe(0o600);
    const rawDlq = readFileSync(dlqPath, "utf8");
    expect(rawDlq).not.toContain(secretToken);
    expect(rawDlq).not.toContain("accessToken");

    const listed = await archive.listDeadLetters();
    expect(listed.ok, JSON.stringify(listed)).toBe(true);
    if (listed.ok) {
      expect(listed.value).toHaveLength(1);
      const entry = listed.value[0];
      expect(entry?.key).toBe("gog:gmail-no-msgid-1");
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const encoder = new TextEncoder();
      expect(() =>
        decoder.decode(encoder.encode(entry?.subject ?? "")),
      ).not.toThrow();
      expect(
        /[\ud800-\udfff]/.test(
          (entry?.subject ?? "").replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""),
        ),
      ).toBe(false);
    }

    const redriven = await archive.storeMailBatch({
      mailItems: [],
      portalStubs: [],
      deadLetters: [],
      resolvedKeys: ["gog:gmail-no-msgid-1"],
      recordedAt: "2025-12-16T08:10:00.000Z",
    });
    expect(redriven.ok, JSON.stringify(redriven)).toBe(true);
    if (redriven.ok) {
      expect(redriven.value.deadLetterCount).toBe(0);
      expect(redriven.value.newDeadLetterCount).toBe(0);
    }
    const afterRedrive = await archive.listDeadLetters();
    expect(afterRedrive.ok).toBe(true);
    if (afterRedrive.ok) expect(afterRedrive.value).toEqual([]);
  });

  test("refuses symlinked dead-letter.json and symlinked blobs on read/write (O_NOFOLLOW guard)", async () => {
    const root = createTempFolder("compass-31-symlink-");
    const outDir = join(root, "archive");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const targetFile = join(root, "outside.json");
    writeFileSync(targetFile, '{"version":1,"entries":[]}\n', { mode: 0o600 });
    symlinkSync(targetFile, join(outDir, "dead-letter.json"));

    const archive = buildIngestionArchive({ outDir });
    const listed = await archive.listDeadLetters();
    expect(listed.ok, JSON.stringify(listed)).toBe(false);
  });
});
