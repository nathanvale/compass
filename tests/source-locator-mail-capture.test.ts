import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildMailSnapshotId } from "../src/mail/locator/rules.ts";
import { sourceLocatorAdapter } from "../src/commands/source-locator-adapter.ts";
import {
  expectedAttachment501Text,
  snapshotArchiveTree,
  withReadOnlyArchive,
} from "./support/feed-conformance-fixture.ts";
import {
  feed101,
  parseFixtureOrigin,
  parseFixtureSession,
  rawBinaryPdfBytes,
} from "./support/feed-ingestion-fixture.ts";
import { seedUnifiedIngestionArchive } from "./support/mail-conformance-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function createTempFolder(suffix: string): string {
  const folder = testFolder(`compass-34-res-${suffix}-`);
  tempFolders.push(folder);
  return folder;
}

describe("offline and hybrid sourceLocatorAdapter across all 5 locator families", () => {
  test("resolves all 5 families offline with zero Portal calls and zero disk writes", async () => {
    const root = createTempFolder("all-five");
    const seeded = await seedUnifiedIngestionArchive(root);
    const beforeTree = snapshotArchiveTree(seeded.outDir);
    const mailSnapshotPath = join(
      seeded.outDir,
      "snapshots",
      "mail",
      `${buildMailSnapshotId(seeded.mailId)}.json`,
    );
    const beforeMtimeMs = statSync(mailSnapshotPath).mtimeMs;

    let portalCalls = 0;
    const countingPortal = {
      requestJson: () => {
        portalCalls += 1;
        return Promise.resolve({
          kind: "ok" as const,
          body: {
            d: {
              total: 1,
              data: [
                {
                  id: 101,
                  title: feed101.title,
                  itemContent: feed101.bodyHtml,
                  createdTimestamp: feed101.occurred,
                  attachments: [],
                },
              ],
            },
          },
        });
      },
    };
    const hybridResolver = sourceLocatorAdapter({
      portal: countingPortal,
      origin: parseFixtureOrigin(),
      session: parseFixtureSession(),
      outputFolder: seeded.outDir,
    });
    const offlineResolver = sourceLocatorAdapter({
      outputFolder: seeded.outDir,
    });

    await withReadOnlyArchive(seeded.outDir, async () => {
      expect(await hybridResolver(seeded.textFeedLocator)).toEqual({
        status: "found",
        text: seeded.hydratedFeedText,
      });
      expect(await hybridResolver(seeded.binaryFeedLocator)).toEqual({
        status: "found",
        text: [
          "Captured Compass Item",
          `locator: ${seeded.binaryFeedLocator}`,
          "title: Bus Timetable",
          "occurred: 2026-12-10T09:15:00.000Z",
          "contentType: application/pdf",
          `sizeBytes: ${String(seeded.hydratedFeedPdfBytes.byteLength)}`,
          `fingerprint: ${seeded.hydratedFeedPdfFp.value}`,
          `blobPath: blobs/sha256/${seeded.hydratedFeedPdfFp.value}`,
        ].join("\n"),
      });
      expect(await hybridResolver("compass:attachment/v1.bguydc")).toEqual({
        status: "found",
        text: expectedAttachment501Text,
      });
      expect(await hybridResolver(seeded.mailLocator)).toEqual({
        status: "found",
        text: [
          "Subject: Swimming Carnival",
          "From: School Office <compass@compass.email>",
          "Occurred: 2026-12-10T09:00:00.000Z",
          "",
          "Bring sunscreen and a hat.",
        ].join("\n"),
      });
      expect(await hybridResolver(seeded.emptyBodyMailLocator)).toEqual({
        status: "found",
        text: [
          "Subject: Header Only Alert",
          "From: School Office <compass@compass.email>",
          "Occurred: 2026-12-10T09:05:00.000Z",
        ].join("\n"),
      });
      expect(await hybridResolver(seeded.mimeLocator)).toEqual({
        status: "found",
        text: [
          "Archived Compass Mail Attachment",
          `locator: ${seeded.mimeLocator}`,
          `parentLocator: ${seeded.mailLocator}`,
          "name: carnival-map.pdf",
          "contentType: application/pdf",
          `sizeBytes: ${String(rawBinaryPdfBytes.byteLength)}`,
          `fingerprint: ${seeded.mimeFp.value}`,
          `blobPath: blobs/sha256/${seeded.mimeFp.value}`,
        ].join("\n"),
      });
      expect(await hybridResolver(seeded.downloadLocator)).toEqual({
        status: "found",
        text: [
          "Archived Compass Mail Attachment",
          `locator: ${seeded.downloadLocator}`,
          `parentLocator: ${seeded.mailLocator}`,
          "name: medical-form.pdf",
          "contentType: application/pdf",
          `sizeBytes: ${String(seeded.downloadPdfBytes.byteLength)}`,
          `fingerprint: ${seeded.downloadPdfFp.value}`,
          `blobPath: blobs/sha256/${seeded.downloadPdfFp.value}`,
        ].join("\n"),
      });
      expect(await hybridResolver(seeded.captureTextLocator)).toEqual({
        status: "found",
        text: seeded.captureText,
      });
      expect(await hybridResolver(seeded.capturePdfLocator)).toEqual({
        status: "found",
        text: [
          "Captured Compass Item",
          `locator: ${seeded.capturePdfLocator}`,
          "title: Uniform List",
          "occurred: 2026-12-10T10:15:00Z",
          "contentType: application/pdf",
          `sizeBytes: ${String(seeded.capturePdfBytes.byteLength)}`,
          `fingerprint: ${seeded.capturePdfFp.value}`,
          `blobPath: blobs/sha256/${seeded.capturePdfFp.value}`,
        ].join("\n"),
      });
      expect(portalCalls).toBe(0);

      expect(await offlineResolver("compass:feed/v1.bgeydc")).toEqual({
        status: "not-found",
      });
      expect(await hybridResolver("compass:feed/v1.bgeydc")).toEqual({
        status: "found",
        text: feed101.bodyText,
      });
      expect(portalCalls).toBe(1);
    });

    expect(snapshotArchiveTree(seeded.outDir)).toEqual(beforeTree);
    expect(statSync(mailSnapshotPath).mtimeMs).toBe(beforeMtimeMs);
  });

  test("handles v2+ version-unknown, malformed locators, challenged live fallback, partial setup, abort, and byte caps", async () => {
    const root = createTempFolder("guards");
    const seeded = await seedUnifiedIngestionArchive(root);
    const offlineResolver = sourceLocatorAdapter({
      outputFolder: seeded.outDir,
    });

    for (const v2Locator of [
      "compass:feed/v2.ba",
      "compass:attachment/v2.ba",
      "compass:mail/v2.ba",
      "compass:mail/attachment/v2.ba",
      "compass-capture:item/v2.ba",
    ]) {
      expect(await offlineResolver(v2Locator)).toEqual({
        status: "version-unknown",
      });
    }

    for (const badLocator of [
      "compass:mail/v1.ba",
      "compass:mail/attachment/v1.ba",
      "compass-capture:item/v1.ba",
      "compass:mail/v1.BAD!",
      "compass:unknown/v1.ba",
    ]) {
      expect(await offlineResolver(badLocator)).toEqual({
        status: "not-found",
      });
    }

    let challengedCalls = 0;
    const challengedResolver = sourceLocatorAdapter({
      portal: {
        requestJson: () => {
          challengedCalls += 1;
          return Promise.resolve({
            kind: "challenged" as const,
            reason: "Cloudflare challenge",
          });
        },
      },
      origin: parseFixtureOrigin(),
      session: parseFixtureSession(),
      outputFolder: seeded.outDir,
    });
    expect(await challengedResolver(seeded.textFeedLocator)).toEqual({
      status: "found",
      text: seeded.hydratedFeedText,
    });
    expect(challengedCalls).toBe(0);
    expect(await challengedResolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
    expect(challengedCalls).toBe(1);

    const aborted = new AbortController();
    aborted.abort();
    const abortedResolver = sourceLocatorAdapter({
      outputFolder: seeded.outDir,
      signal: aborted.signal,
    });
    expect(await abortedResolver(seeded.mailLocator)).toEqual({
      status: "unavailable",
    });

    for (const badMax of [-1, 1.5, Number.NaN]) {
      const badCapResolver = sourceLocatorAdapter({
        outputFolder: seeded.outDir,
        maxArchivedBytes: badMax,
      });
      expect(await badCapResolver(seeded.captureTextLocator)).toEqual({
        status: "unavailable",
      });
    }

    const tinyCapResolver = sourceLocatorAdapter({
      outputFolder: seeded.outDir,
      maxArchivedBytes: 4,
    });
    expect(await tinyCapResolver(seeded.captureTextLocator)).toEqual({
      status: "unavailable",
    });

    const partialResolver: unknown = Reflect.apply(
      sourceLocatorAdapter,
      undefined,
      [
        {
          portal: {
            requestJson: () => Promise.resolve({ kind: "expired" as const }),
          },
          outputFolder: seeded.outDir,
        },
      ],
    );
    expect(typeof partialResolver).toBe("function");
    if (typeof partialResolver === "function") {
      const outcome: unknown = await Promise.resolve(
        Reflect.apply(partialResolver, undefined, [seeded.mailLocator]),
      );
      expect(outcome).toEqual({ status: "unavailable" });
    }
  });

  test("returns unavailable on corrupted CAS blobs, corrupt snapshot JSON, and symlinked blobs or snapshots", async () => {
    const root = createTempFolder("corruption");
    const seeded = await seedUnifiedIngestionArchive(root);
    const resolver = sourceLocatorAdapter({ outputFolder: seeded.outDir });

    const captureBlobPath = join(
      seeded.outDir,
      "blobs",
      "sha256",
      seeded.captureTextFp.value,
    );
    const originalBytes = Buffer.from(seeded.captureText, "utf8");
    const mutatedBytes = Buffer.from(originalBytes);
    mutatedBytes[0] = mutatedBytes[0] === 0x58 ? 0x59 : 0x58;
    chmodSync(captureBlobPath, 0o600);
    writeFileSync(captureBlobPath, mutatedBytes);
    expect(await resolver(seeded.captureTextLocator)).toEqual({
      status: "unavailable",
    });

    const mimeBlobPath = join(
      seeded.outDir,
      "blobs",
      "sha256",
      seeded.mimeFp.value,
    );
    const mutatedPdf = Buffer.from(rawBinaryPdfBytes);
    mutatedPdf[mutatedPdf.byteLength - 1] =
      (mutatedPdf[mutatedPdf.byteLength - 1] ?? 0) ^ 0x01;
    chmodSync(mimeBlobPath, 0o600);
    writeFileSync(mimeBlobPath, mutatedPdf);
    expect(await resolver(seeded.mimeLocator)).toEqual({
      status: "unavailable",
    });

    const downloadBlobPath = join(
      seeded.outDir,
      "blobs",
      "sha256",
      seeded.downloadPdfFp.value,
    );
    const outsideFile = join(root, "outside.bin");
    writeFileSync(outsideFile, seeded.downloadPdfBytes);
    unlinkSync(downloadBlobPath);
    symlinkSync(outsideFile, downloadBlobPath);
    expect(await resolver(seeded.downloadLocator)).toEqual({
      status: "unavailable",
    });

    const feedSnapshotPath = join(
      seeded.outDir,
      "snapshots",
      "feed",
      "8001.json",
    );
    writeFileSync(feedSnapshotPath, "{not-valid-json");
    expect(await resolver(seeded.textFeedLocator)).toEqual({
      status: "unavailable",
    });

    const mailSnapshotPath = join(
      seeded.outDir,
      "snapshots",
      "mail",
      `${buildMailSnapshotId(seeded.mailId)}.json`,
    );
    const outsideSnapshot = join(root, "outside-mail.json");
    writeFileSync(outsideSnapshot, "{}");
    unlinkSync(mailSnapshotPath);
    symlinkSync(outsideSnapshot, mailSnapshotPath);
    expect(await resolver(seeded.mailLocator)).toEqual({
      status: "unavailable",
    });
  });
});
