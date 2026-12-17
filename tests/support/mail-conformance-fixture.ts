import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CapturePayload } from "../../src/capture/rules.ts";
import {
  buildFeedLocator,
  ExportWindow,
  IsoTimestamp,
  parseExportSubject,
} from "../../src/feed/rules.ts";
import { buildIngestionArchive } from "../../src/archive/ingestion-archive.ts";
import type { MailAttachmentKey } from "../../src/mail/rules.ts";
import {
  ByteLimit,
  ContentFingerprint,
  MailMessageId,
  PortalStubId,
  SchoolId,
} from "../../src/mail/rules.ts";
import {
  buildCaptureExportBatch,
  buildCaptureLocator,
  buildMailAttachmentLocator,
  buildMailExportBatch,
  buildMailLocator,
} from "../../src/mail/locator/rules.ts";
import { FeedItemId } from "../../src/portal/rules.ts";
import { feedIngestionDeclarations } from "../../src/commands/source-locator-adapter.ts";
import { rawBinaryPdfBytes } from "./feed-ingestion-fixture.ts";
import { mustParseMailValue } from "./mail-export-fixture.ts";

export function fingerprintBytes(bytes: Buffer): ContentFingerprint {
  return mustParseMailValue(
    ContentFingerprint.parse(createHash("sha256").update(bytes).digest("hex")),
  );
}

export function makeArchiveTestPayload(
  root: string,
  name: string,
  kind: "text" | "pdf",
  bytes: Buffer,
): CapturePayload {
  const path = join(root, name);
  writeFileSync(path, bytes);
  return {
    path,
    extension: kind === "text" ? ".txt" : ".pdf",
    contentType: kind === "text" ? "text/plain" : "application/pdf",
    sizeBytes: bytes.byteLength,
    fingerprint: fingerprintBytes(bytes),
  };
}

export function writeRawCaptureSnapshot(
  outDir: string,
  bytes: Buffer,
  title: string,
  contentType: string,
): string {
  const blobsDir = join(outDir, "blobs", "sha256");
  const captureDir = join(outDir, "snapshots", "capture");
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  mkdirSync(captureDir, { recursive: true, mode: 0o700 });
  const fp = fingerprintBytes(bytes);
  const locator = buildCaptureLocator(fp);
  writeFileSync(join(blobsDir, fp.value), bytes, { mode: 0o600 });
  writeFileSync(
    join(captureDir, `${fp.value}.json`),
    JSON.stringify({
      version: 1,
      kind: "captured-item",
      locator,
      title,
      occurred: "2026-12-10T12:00:00.000Z",
      contentType,
      sizeBytes: bytes.byteLength,
      fingerprint: fp.value,
      recordedAt: "2026-12-10T12:00:00.000Z",
    }),
    { mode: 0o600 },
  );
  return locator;
}

function writeCaptureFile(options: {
  readonly root: string;
  readonly fileName: string;
  readonly extension: CapturePayload["extension"];
  readonly contentType: CapturePayload["contentType"];
  readonly bytes: Buffer;
}): CapturePayload {
  const path = join(options.root, options.fileName);
  writeFileSync(path, options.bytes);
  return {
    path,
    extension: options.extension,
    contentType: options.contentType,
    sizeBytes: options.bytes.byteLength,
    fingerprint: fingerprintBytes(options.bytes),
  };
}

export async function seedUnifiedIngestionArchive(root: string) {
  const outDir = join(root, "archive");
  const stagingDir = join(root, "capture-inputs");
  mkdirSync(stagingDir, { recursive: true });
  const archive = buildIngestionArchive({ outDir });

  const legacyAttDir = join(outDir, "101");
  mkdirSync(legacyAttDir, { recursive: true });
  writeFileSync(
    join(legacyAttDir, "501-permission-slip.pdf"),
    rawBinaryPdfBytes,
  );

  const mailId = mustParseMailValue(
    MailMessageId.parse("<mail-1@example-vic.compass.education>"),
  );
  const emptyBodyMailId = mustParseMailValue(
    MailMessageId.parse("<mail-empty@example-vic.compass.education>"),
  );
  const mailLocator = buildMailLocator(mailId);
  const emptyBodyMailLocator = buildMailLocator(emptyBodyMailId);
  const mimeKey: MailAttachmentKey = { kind: "mime", partId: "2" };
  const mimeLocator = buildMailAttachmentLocator(mailId, mimeKey);
  const downloadUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const downloadKey: MailAttachmentKey = {
    kind: "portal-download",
    downloadUuid,
  };
  const downloadLocator = buildMailAttachmentLocator(mailId, downloadKey);
  const textFeedId = mustParseMailValue(FeedItemId.parse(8001));
  const binaryFeedId = mustParseMailValue(FeedItemId.parse(8002));
  const textFeedLocator = buildFeedLocator(textFeedId);
  const binaryFeedLocator = buildFeedLocator(binaryFeedId);
  const schoolId = mustParseMailValue(SchoolId.parse("school-a.vic.edu.au"));

  const mimeStaged = await archive.stageAttachmentDownload({
    maxBytes: mustParseMailValue(ByteLimit.parse(1024 * 1024)),
    downloadToPath: (stagingPath) => {
      writeFileSync(stagingPath, rawBinaryPdfBytes);
      return Promise.resolve({ ok: true as const });
    },
  });
  if (!mimeStaged.ok) throw new Error("Failed staging MIME attachment.");

  const stored = await archive.storeMailBatch({
    mailItems: [
      {
        mailMessageId: mailId,
        locator: mailLocator,
        occurred: "2026-12-10T09:00:00.000Z",
        from: "School Office <compass@compass.email>",
        subject: "Swimming Carnival",
        bodyText: "Bring sunscreen and a hat.",
        schoolId: schoolId.value,
        attachments: [
          {
            key: mimeKey,
            locator: mimeLocator,
            name: "carnival-map.pdf",
            contentType: "application/pdf",
            sizeBytes: mimeStaged.value.bytes,
            fingerprint: mimeStaged.value.fingerprint,
          },
        ],
      },
      {
        mailMessageId: emptyBodyMailId,
        locator: emptyBodyMailLocator,
        occurred: "2026-12-10T09:05:00.000Z",
        from: "School Office <compass@compass.email>",
        subject: "Header Only Alert",
        bodyText: "   ",
        schoolId: schoolId.value,
        attachments: [],
      },
    ],
    portalStubs: [
      {
        stubId: mustParseMailValue(PortalStubId.parse("news:8001")),
        kind: "news-stub",
        feedItemId: textFeedId,
        feedLocator: textFeedLocator,
        title: "Library Hours",
        occurred: "2026-12-10T09:10:00.000Z",
        mailMessageId: mailId,
        schoolId,
      },
      {
        stubId: mustParseMailValue(PortalStubId.parse("news:8002")),
        kind: "news-stub",
        feedItemId: binaryFeedId,
        feedLocator: binaryFeedLocator,
        title: "Bus Timetable",
        occurred: "2026-12-10T09:15:00.000Z",
        mailMessageId: mailId,
        schoolId,
      },
      {
        stubId: mustParseMailValue(
          PortalStubId.parse(`download:${downloadUuid}`),
        ),
        kind: "portal-download",
        downloadUuid,
        name: "medical-form.pdf",
        parentMailLocator: mailLocator,
        occurred: "2026-12-10T09:20:00.000Z",
        mailMessageId: mailId,
      },
    ],
    deadLetters: [],
    resolvedKeys: [],
    recordedAt: "2026-12-10T09:30:00.000Z",
  });
  if (!stored.ok) throw new Error(stored.reason);

  const hydratedFeedText = "Library opens at 8:30am on weekdays.";
  const hydratedFeedTextPayload = writeCaptureFile({
    root: stagingDir,
    fileName: "library.txt",
    extension: ".txt",
    contentType: "text/plain",
    bytes: Buffer.from(hydratedFeedText, "utf8"),
  });
  const stagedNewsText = await archive.stageCapture({
    kind: "resolve-stub",
    stubId: mustParseMailValue(PortalStubId.parse("news:8001")),
    payload: hydratedFeedTextPayload,
    recordedAt: "2026-12-10T09:31:00.000Z",
  });
  if (!stagedNewsText.ok) throw new Error(stagedNewsText.reason);

  const hydratedFeedPdfBytes = Buffer.concat([
    rawBinaryPdfBytes,
    Buffer.from("\n%bus-timetable\n", "utf8"),
  ]);
  const hydratedFeedPdfPayload = writeCaptureFile({
    root: stagingDir,
    fileName: "bus.pdf",
    extension: ".pdf",
    contentType: "application/pdf",
    bytes: hydratedFeedPdfBytes,
  });
  const stagedNewsPdf = await archive.stageCapture({
    kind: "resolve-stub",
    stubId: mustParseMailValue(PortalStubId.parse("news:8002")),
    payload: hydratedFeedPdfPayload,
    recordedAt: "2026-12-10T09:32:00.000Z",
  });
  if (!stagedNewsPdf.ok) throw new Error(stagedNewsPdf.reason);

  const downloadPdfBytes = Buffer.concat([
    rawBinaryPdfBytes,
    Buffer.from("\n%medical-form\n", "utf8"),
  ]);
  const downloadPdfPayload = writeCaptureFile({
    root: stagingDir,
    fileName: "medical.pdf",
    extension: ".pdf",
    contentType: "application/pdf",
    bytes: downloadPdfBytes,
  });
  const stagedDownload = await archive.stageCapture({
    kind: "resolve-stub",
    stubId: mustParseMailValue(PortalStubId.parse(`download:${downloadUuid}`)),
    payload: downloadPdfPayload,
    recordedAt: "2026-12-10T09:33:00.000Z",
  });
  if (!stagedDownload.ok) throw new Error(stagedDownload.reason);

  const captureText = "Choir rehearsal moved to Thursday.";
  const captureTextBytes = Buffer.from(captureText, "utf8");
  const captureTextPayload = writeCaptureFile({
    root: stagingDir,
    fileName: "choir.md",
    extension: ".md",
    contentType: "text/markdown",
    bytes: captureTextBytes,
  });
  const stagedCaptureText = await archive.stageCapture({
    kind: "standalone",
    title: "Choir Rehearsal",
    occurred: mustParseMailValue(IsoTimestamp.parse("2026-12-10T10:00:00Z")),
    payload: captureTextPayload,
    recordedAt: "2026-12-10T10:01:00.000Z",
  });
  if (!stagedCaptureText.ok) throw new Error(stagedCaptureText.reason);

  const capturePdfBytes = Buffer.concat([
    rawBinaryPdfBytes,
    Buffer.from("\n%uniform-list\n", "utf8"),
  ]);
  const capturePdfPayload = writeCaptureFile({
    root: stagingDir,
    fileName: "uniform.pdf",
    extension: ".pdf",
    contentType: "application/pdf",
    bytes: capturePdfBytes,
  });
  const stagedCapturePdf = await archive.stageCapture({
    kind: "standalone",
    title: "Uniform List",
    occurred: mustParseMailValue(IsoTimestamp.parse("2026-12-10T10:15:00Z")),
    payload: capturePdfPayload,
    recordedAt: "2026-12-10T10:16:00.000Z",
  });
  if (!stagedCapturePdf.ok) throw new Error(stagedCapturePdf.reason);

  const window = mustParseMailValue(
    ExportWindow.parse({
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
      lookbackDays: 0,
    }),
  );
  const subject = mustParseMailValue(
    parseExportSubject({ record: "person/student-1" }),
  );
  const mailBatch = mustParseMailValue(
    buildMailExportBatch({
      window,
      subject,
      declarations: feedIngestionDeclarations,
      items: [
        {
          mailMessageId: mailId,
          occurred: "2026-12-10T09:00:00.000Z",
          attachmentKeys: [mimeKey],
        },
      ],
      resolvedStubs: [
        {
          kind: "news-stub",
          feedItemId: textFeedId,
          occurred: "2026-12-10T09:10:00.000Z",
        },
        {
          kind: "portal-download",
          mailMessageId: mailId,
          downloadUuid,
          occurred: "2026-12-10T09:20:00.000Z",
        },
      ],
    }),
  );
  const captureBatch = mustParseMailValue(
    buildCaptureExportBatch({
      window,
      subject,
      declarations: feedIngestionDeclarations,
      items: [
        {
          fingerprint: captureTextPayload.fingerprint,
          occurred: "2026-12-10T10:00:00Z",
        },
        {
          fingerprint: capturePdfPayload.fingerprint,
          occurred: "2026-12-10T10:15:00Z",
        },
      ],
    }),
  );

  return {
    outDir,
    mailId,
    mailLocator,
    emptyBodyMailLocator,
    mimeKey,
    mimeLocator,
    mimeFp: mimeStaged.value.fingerprint,
    downloadKey,
    downloadLocator,
    downloadPdfBytes,
    downloadPdfFp: downloadPdfPayload.fingerprint,
    textFeedId,
    textFeedLocator,
    hydratedFeedText,
    binaryFeedLocator,
    hydratedFeedPdfBytes,
    hydratedFeedPdfFp: hydratedFeedPdfPayload.fingerprint,
    captureTextLocator: buildCaptureLocator(captureTextPayload.fingerprint),
    captureText,
    captureTextBytes,
    captureTextFp: captureTextPayload.fingerprint,
    capturePdfLocator: buildCaptureLocator(capturePdfPayload.fingerprint),
    capturePdfBytes,
    capturePdfFp: capturePdfPayload.fingerprint,
    mailBatch,
    captureBatch,
  };
}
