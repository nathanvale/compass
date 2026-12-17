import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildFeedLocator, IsoTimestamp } from "../src/feed/rules.ts";
import type { PortalStubArchiveInput } from "../src/archive/ingestion-archive.ts";
import { buildIngestionArchive } from "../src/archive/ingestion-archive.ts";
import type { MailAttachmentKey } from "../src/mail/rules.ts";
import {
  ByteLimit,
  MailMessageId,
  PortalStubId,
  SchoolId,
} from "../src/mail/rules.ts";
import {
  buildCaptureLocator,
  buildMailAttachmentLocator,
  buildMailLocator,
  buildMailSnapshotId,
} from "../src/mail/locator/rules.ts";
import { FeedItemId } from "../src/portal/rules.ts";
import { sourceLocatorAdapter } from "../src/commands/source-locator-adapter.ts";
import { expectedAttachment501Text } from "./support/feed-conformance-fixture.ts";
import { rawBinaryPdfBytes } from "./support/feed-ingestion-fixture.ts";
import {
  makeArchiveTestPayload,
  seedUnifiedIngestionArchive,
  writeRawCaptureSnapshot,
} from "./support/mail-conformance-fixture.ts";
import { mustParseMailValue } from "./support/mail-export-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];
const lockedPaths: string[] = [];
const okDownload: { readonly ok: true } = { ok: true };

afterEach(() => {
  while (lockedPaths.length > 0) {
    const target = lockedPaths.pop();
    if (target !== undefined && existsSync(target)) chmodSync(target, 0o700);
  }
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function tempDir(suffix: string): string {
  const folder = testFolder(`compass-arch-read-${suffix}-`);
  tempFolders.push(folder);
  return folder;
}

function makeEmptyNewsStub(
  id: number,
  occurred: string,
  mailMessageId: MailMessageId,
  schoolId: SchoolId,
): PortalStubArchiveInput {
  const feedItemId = mustParseMailValue(FeedItemId.parse(id));
  return {
    stubId: mustParseMailValue(PortalStubId.parse(`news:${String(id)}`)),
    kind: "news-stub",
    feedItemId,
    feedLocator: buildFeedLocator(feedItemId),
    title: "",
    occurred,
    mailMessageId,
    schoolId,
  };
}

describe("IngestionArchive.readOriginal and offline edge cases", () => {
  test("resolves all 5 locator families directly, handles v2+, missing root, and 0o000 archive", async () => {
    const root = tempDir("five-families");
    const seeded = await seedUnifiedIngestionArchive(root);
    const archive = buildIngestionArchive({ outDir: seeded.outDir });
    const attLocator = "compass:attachment/v1.bguydc";

    expect(await archive.readOriginal(seeded.textFeedLocator)).toEqual({
      status: "found",
      text: seeded.hydratedFeedText,
    });
    expect(await archive.readOriginal(attLocator)).toEqual({
      status: "found",
      text: expectedAttachment501Text,
    });
    const mailOut = await archive.readOriginal(seeded.mailLocator);
    const attOut = await archive.readOriginal(seeded.mimeLocator);
    expect(mailOut.status === "found" && mailOut.text).toContain("Swimming");
    expect(attOut.status === "found" && attOut.text).toContain("Attachment");
    expect(await archive.readOriginal(seeded.captureTextLocator)).toEqual({
      status: "found",
      text: seeded.captureText,
    });

    const allFive = [
      seeded.textFeedLocator,
      attLocator,
      seeded.mailLocator,
      seeded.mimeLocator,
      seeded.captureTextLocator,
    ];
    const missing = buildIngestionArchive({ outDir: join(root, "missing") });
    for (const loc of allFive) {
      expect(await archive.readOriginal(loc.replace("/v1.", "/v2."))).toEqual({
        status: "version-unknown",
      });
      expect(await missing.readOriginal(loc)).toEqual({ status: "not-found" });
    }

    lockedPaths.push(seeded.outDir);
    chmodSync(seeded.outDir, 0o000);
    for (const loc of allFive) {
      expect(await archive.readOriginal(loc)).toEqual({
        status: "unavailable",
      });
    }
    chmodSync(seeded.outDir, 0o700);
  });

  test("rejects trailing-slash symlink outDir and whitespace-only outDir", async () => {
    const root = tempDir("symlink-slash");
    const seeded = await seedUnifiedIngestionArchive(root);
    const symlinkDir = join(root, "archive-link");
    symlinkSync(seeded.outDir, symlinkDir);
    const slash = `${symlinkDir}/`;

    for (const [label, fn] of [
      [
        "slash-archive",
        () =>
          buildIngestionArchive({ outDir: slash }).readOriginal(
            seeded.mailLocator,
          ),
      ],
      [
        "slash-adapter",
        () =>
          sourceLocatorAdapter({ outputFolder: slash })(
            seeded.captureTextLocator,
          ),
      ],
      [
        "blank-archive",
        () =>
          buildIngestionArchive({ outDir: "   " }).readOriginal(
            seeded.mailLocator,
          ),
      ],
    ] satisfies readonly (readonly [string, () => Promise<unknown>])[]) {
      expect(await fn(), label).toEqual({ status: "unavailable" });
    }
  });

  test("allows 0-byte mail-attachment with maxArchivedBytes: 0 and enforces blob cap inside blob verification", async () => {
    const root = tempDir("byte-caps");
    const outDir = join(root, "archive");
    const archive = buildIngestionArchive({ outDir });
    const mailId = mustParseMailValue(
      MailMessageId.parse("<zero-byte@example-vic.compass.education>"),
    );
    const attKey: MailAttachmentKey = { kind: "mime", partId: "2" };
    const attLocator = buildMailAttachmentLocator(mailId, attKey);
    const schoolId = mustParseMailValue(SchoolId.parse("school-a.vic.edu.au"));

    const stagedZero = await archive.stageAttachmentDownload({
      maxBytes: mustParseMailValue(ByteLimit.parse(1024)),
      downloadToPath: (stagingPath) => {
        writeFileSync(stagingPath, Buffer.alloc(0));
        return Promise.resolve(okDownload);
      },
    });
    if (!stagedZero.ok) throw new Error("Failed staging 0-byte attachment.");

    const stored = await archive.storeMailBatch({
      mailItems: [
        {
          mailMessageId: mailId,
          locator: buildMailLocator(mailId),
          occurred: "2026-12-10T09:00:00.000Z",
          from: "School Office <compass@compass.email>",
          subject: "Zero Byte Notice",
          bodyText: "See empty file.",
          schoolId: schoolId.value,
          attachments: [
            {
              key: attKey,
              locator: attLocator,
              name: "?userId=123",
              contentType: "text/plain",
              sizeBytes: 0,
              fingerprint: stagedZero.value.fingerprint,
            },
          ],
        },
      ],
      portalStubs: [],
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2026-12-10T12:00:00.000Z",
    });
    if (!stored.ok) throw new Error("Failed storing 0-byte mail batch.");

    const zeroOut = await sourceLocatorAdapter({
      outputFolder: outDir,
      maxArchivedBytes: 0,
    })(attLocator);
    expect(zeroOut.status === "found" && zeroOut.text).toContain(
      "sizeBytes: 0",
    );

    const mailLocator = buildMailLocator(mailId);
    const mailSnapPath = join(
      outDir,
      "snapshots",
      "mail",
      `${buildMailSnapshotId(mailId)}.json`,
    );
    const expectedMailText =
      "Subject: Zero Byte Notice\nFrom: School Office <compass@compass.email>\nOccurred: 2026-12-10T09:00:00.000Z\n\nSee empty file.";
    const renderedMailBytes = Buffer.byteLength(expectedMailText, "utf8");
    expect(renderedMailBytes).toBeLessThan(statSync(mailSnapPath).size);
    expect(
      await sourceLocatorAdapter({
        outputFolder: outDir,
        maxArchivedBytes: renderedMailBytes,
      })(mailLocator),
    ).toEqual({ status: "found", text: expectedMailText });
    expect(
      await sourceLocatorAdapter({
        outputFolder: outDir,
        maxArchivedBytes: renderedMailBytes - 1,
      })(mailLocator),
    ).toEqual({ status: "unavailable" });

    const occurred = mustParseMailValue(
      IsoTimestamp.parse("2026-12-10T10:00:00.000Z"),
    );
    const stageText = async (name: string, title: string, text: string) => {
      const payload = makeArchiveTestPayload(
        root,
        name,
        "text",
        Buffer.from(text, "utf8"),
      );
      const staged = await archive.stageCapture({
        kind: "standalone",
        title,
        occurred,
        payload,
        recordedAt: "2026-12-10T10:00:00.000Z",
      });
      if (!staged.ok) throw new Error(`Failed staging ${title}.`);
      const snapSize = statSync(
        join(
          outDir,
          "snapshots",
          "capture",
          `${payload.fingerprint.value}.json`,
        ),
      ).size;
      return {
        locator: buildCaptureLocator(payload.fingerprint),
        sizeBytes: payload.sizeBytes,
        snapSize,
      };
    };
    const smallText = "Short capture text (24b)";
    const small = await stageText("small.txt", "Small Capture", smallText);
    expect(small.sizeBytes).toBeLessThan(small.snapSize);
    expect(
      await sourceLocatorAdapter({
        outputFolder: outDir,
        maxArchivedBytes: small.sizeBytes,
      })(small.locator),
    ).toEqual({ status: "found", text: smallText });

    const large = await stageText(
      "large.txt",
      "Large Capture",
      "B".repeat(small.snapSize + 200),
    );
    expect(large.snapSize).toBeLessThan(large.sizeBytes);
    expect(
      await sourceLocatorAdapter({
        outputFolder: outDir,
        maxArchivedBytes: large.snapSize + 10,
      })(large.locator),
    ).toEqual({ status: "unavailable" });
  });

  test("resolves > 25 MiB PDF blob and > 10 MiB mail snapshot under default limits", async () => {
    const root = tempDir("large-defaults");
    const outDir = join(root, "archive");
    const bigPdf = Buffer.alloc(26 * 1024 * 1024, 0x20);
    bigPdf.set(rawBinaryPdfBytes, 0);
    const pdfLocator = writeRawCaptureSnapshot(
      outDir,
      bigPdf,
      "26 MiB Handbook",
      "application/pdf",
    );

    const mailDir = join(outDir, "snapshots", "mail");
    mkdirSync(mailDir, { recursive: true, mode: 0o700 });
    const bigMailId = mustParseMailValue(
      MailMessageId.parse("<big-mail@example-vic.compass.education>"),
    );
    const bigMailLocator = buildMailLocator(bigMailId);
    writeFileSync(
      join(mailDir, `${buildMailSnapshotId(bigMailId)}.json`),
      JSON.stringify({
        version: 1,
        kind: "mail-item",
        locator: bigMailLocator,
        occurred: "2026-12-10T12:05:00.000Z",
        from: "School Office <compass@compass.email>",
        subject: "11 MiB Newsletter",
        bodyText: "M".repeat(11 * 1024 * 1024),
        schoolId: "school-a.vic.edu.au",
      }),
      { mode: 0o600 },
    );

    const resolver = sourceLocatorAdapter({ outputFolder: outDir });
    const pdfOut = await resolver(pdfLocator);
    const mailOut = await resolver(bigMailLocator);
    expect(pdfOut.status === "found" && pdfOut.text).toContain(
      `sizeBytes: ${String(bigPdf.byteLength)}`,
    );
    expect(mailOut.status).toBe("found");
    if (mailOut.status === "found") {
      expect(mailOut.text.length).toBeGreaterThan(11 * 1024 * 1024);
    }
  });

  test("resolves empty-subject mail items and empty-subject hydrated news stubs", async () => {
    const root = tempDir("empty-subject");
    const outDir = join(root, "archive");
    const archive = buildIngestionArchive({ outDir });
    const schoolId = mustParseMailValue(SchoolId.parse("school-a.vic.edu.au"));
    const withBodyId = mustParseMailValue(
      MailMessageId.parse("<empty-subj-body@example-vic.compass.education>"),
    );
    const noBodyId = mustParseMailValue(
      MailMessageId.parse("<empty-subj-nobody@example-vic.compass.education>"),
    );
    const textFeedId = mustParseMailValue(FeedItemId.parse(9101));
    const pdfFeedId = mustParseMailValue(FeedItemId.parse(9102));

    const mailItem = (
      id: MailMessageId,
      occurred: string,
      bodyText: string,
    ) => ({
      mailMessageId: id,
      locator: buildMailLocator(id),
      occurred,
      from: "School Office <compass@compass.email>",
      subject: "",
      bodyText,
      schoolId: schoolId.value,
      attachments: [],
    });
    const stored = await archive.storeMailBatch({
      mailItems: [
        mailItem(
          withBodyId,
          "2026-12-10T08:00:00.000Z",
          "Body without subject.",
        ),
        mailItem(noBodyId, "2026-12-10T08:05:00.000Z", ""),
      ],
      portalStubs: [
        makeEmptyNewsStub(
          9101,
          "2026-12-10T08:10:00.000Z",
          withBodyId,
          schoolId,
        ),
        makeEmptyNewsStub(
          9102,
          "2026-12-10T08:15:00.000Z",
          withBodyId,
          schoolId,
        ),
      ],
      deadLetters: [],
      resolvedKeys: [],
      recordedAt: "2026-12-10T12:00:00.000Z",
    });
    if (!stored.ok) throw new Error("Failed storing empty-subject batch.");

    const newsBody = "Empty-subject news text.";
    for (const [id, name, kind, bytes] of [
      ["news:9101", "news-9101.txt", "text", Buffer.from(newsBody, "utf8")],
      ["news:9102", "news-9102.pdf", "pdf", Buffer.from(rawBinaryPdfBytes)],
    ] satisfies readonly (readonly [
      string,
      string,
      "text" | "pdf",
      Buffer,
    ])[]) {
      const staged = await archive.stageCapture({
        kind: "resolve-stub",
        stubId: mustParseMailValue(PortalStubId.parse(id)),
        payload: makeArchiveTestPayload(root, name, kind, bytes),
        recordedAt: "2026-12-10T12:00:00.000Z",
      });
      if (!staged.ok) throw new Error(`Failed staging ${id}.`);
    }

    const resolver = sourceLocatorAdapter({ outputFolder: outDir });
    expect(await resolver(buildMailLocator(withBodyId))).toEqual({
      status: "found",
      text: "Subject: \nFrom: School Office <compass@compass.email>\nOccurred: 2026-12-10T08:00:00.000Z\n\nBody without subject.",
    });
    expect(await resolver(buildMailLocator(noBodyId))).toEqual({
      status: "found",
      text: "Subject: \nFrom: School Office <compass@compass.email>\nOccurred: 2026-12-10T08:05:00.000Z",
    });
    expect(await resolver(buildFeedLocator(textFeedId))).toEqual({
      status: "found",
      text: newsBody,
    });
    const pdfOut = await resolver(buildFeedLocator(pdfFeedId));
    expect(pdfOut.status === "found" && pdfOut.text).toContain("title: ");
    expect(pdfOut.status === "found" && pdfOut.text).toContain(
      "application/pdf",
    );
  });

  test("rejects invalid UTF-8 text blobs, 0o000 snapshot/blob files, and null live setup", async () => {
    const root = tempDir("hardening");
    const seeded = await seedUnifiedIngestionArchive(root);
    const resolver = sourceLocatorAdapter({ outputFolder: seeded.outDir });

    const invalidLoc = writeRawCaptureSnapshot(
      seeded.outDir,
      Buffer.from([0xff, 0xfe, 0xfd]),
      "Invalid UTF-8 Capture",
      "text/plain",
    );
    expect(await resolver(invalidLoc)).toEqual({ status: "unavailable" });

    const mailSnapPath = join(
      seeded.outDir,
      "snapshots",
      "mail",
      `${buildMailSnapshotId(seeded.mailId)}.json`,
    );
    const mimeBlobPath = join(
      seeded.outDir,
      "blobs",
      "sha256",
      seeded.mimeFp.value,
    );
    for (const [locked, loc] of [
      [mailSnapPath, seeded.mailLocator],
      [mimeBlobPath, seeded.mimeLocator],
    ]) {
      if (locked === undefined || loc === undefined) continue;
      lockedPaths.push(locked);
      chmodSync(locked, 0o000);
      expect(await resolver(loc)).toEqual({ status: "unavailable" });
      chmodSync(locked, 0o600);
    }

    const nullResolver: unknown = Reflect.apply(
      sourceLocatorAdapter,
      undefined,
      [
        {
          portal: null,
          origin: null,
          session: null,
          outputFolder: seeded.outDir,
        },
      ],
    );
    expect(typeof nullResolver).toBe("function");
    if (typeof nullResolver === "function") {
      expect(
        await Promise.resolve(
          Reflect.apply(nullResolver, undefined, [seeded.mailLocator]),
        ),
      ).toEqual({ status: "unavailable" });
    }
  });
});
