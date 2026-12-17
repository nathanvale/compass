import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  ConnectorConformanceSubject,
  ReadIdentityOutcome,
} from "agent-wiki-core/connector-kit";
import { connectorConformance } from "agent-wiki-core/connector-kit";
import { buildFeedLocator, parseSourceLocator } from "../src/feed/rules.ts";
import type { MailAttachmentKey } from "../src/mail/rules.ts";
import { MailMessageId } from "../src/mail/rules.ts";
import {
  buildCaptureLocator,
  buildMailAttachmentLocator,
  buildMailLocator,
  parseMailCaptureLocator,
} from "../src/mail/locator/rules.ts";
import { FeedItemId } from "../src/portal/rules.ts";
import {
  feedIngestionDeclarations,
  sourceLocatorAdapter,
} from "../src/commands/source-locator-adapter.ts";
import {
  snapshotArchiveTree,
  withReadOnlyArchive,
} from "./support/feed-conformance-fixture.ts";
import {
  fingerprintBytes,
  seedUnifiedIngestionArchive,
} from "./support/mail-conformance-fixture.ts";
import { mustParseMailValue } from "./support/mail-export-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];
const lockedPaths: Array<{ readonly path: string; readonly mode: number }> = [];

afterEach(() => {
  while (lockedPaths.length > 0) {
    const entry = lockedPaths.pop();
    if (entry !== undefined) {
      try {
        chmodSync(entry.path, entry.mode);
      } catch {
        void 0;
      }
    }
  }
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function createTempFolder(suffix: string): string {
  const folder = testFolder(`compass-34-conf-${suffix}-`);
  tempFolders.push(folder);
  return folder;
}

function lockMode(path: string, mode: number, restoreMode: number): void {
  chmodSync(path, mode);
  lockedPaths.push({ path, mode: restoreMode });
}

type MailConformanceRecord =
  | {
      readonly kind: "mail";
      readonly mailMessageId: string;
      readonly subject: string;
    }
  | {
      readonly kind: "mail-attachment";
      readonly mailMessageId: string;
      readonly key: MailAttachmentKey;
      readonly name: string;
    }
  | {
      readonly kind: "feed";
      readonly feedItemId: number;
      readonly title: string;
    };

type CaptureConformanceRecord = {
  readonly filePath: string;
  readonly bytes: Buffer;
};

function makeMailRecordLocator(record: MailConformanceRecord): string {
  switch (record.kind) {
    case "mail":
      return buildMailLocator(
        mustParseMailValue(MailMessageId.parse(record.mailMessageId)),
      );
    case "mail-attachment":
      return buildMailAttachmentLocator(
        mustParseMailValue(MailMessageId.parse(record.mailMessageId)),
        record.key,
      );
    case "feed":
      return buildFeedLocator(
        mustParseMailValue(FeedItemId.parse(record.feedItemId)),
      );
    default: {
      const unhandled: never = record;
      return unhandled;
    }
  }
}

function readMailIdentity(locator: string): ReadIdentityOutcome {
  const feedParsed = parseSourceLocator(locator);
  if (feedParsed.kind === "version-unknown") {
    return { status: "version-unknown" };
  }
  if (feedParsed.kind === "feed") {
    return {
      status: "ok",
      identity: `feed:${String(feedParsed.feedItemId.value)}`,
    };
  }
  const mailParsed = parseMailCaptureLocator(locator);
  switch (mailParsed.kind) {
    case "version-unknown":
      return { status: "version-unknown" };
    case "mail":
      return { status: "ok", identity: `mail:${mailParsed.snapshotId}` };
    case "mail-attachment":
      return {
        status: "ok",
        identity: `mail-attachment:${mailParsed.snapshotId}`,
      };
    case "capture":
    case "invalid":
      return { status: "malformed" };
    default: {
      const unhandled: never = mailParsed;
      return unhandled;
    }
  }
}

function mailIdentityOf(record: MailConformanceRecord): string {
  const outcome = readMailIdentity(makeMailRecordLocator(record));
  if (outcome.status !== "ok") {
    throw new Error("Expected valid mail identity.");
  }
  return outcome.identity;
}

function makeCaptureRecordLocator(record: CaptureConformanceRecord): string {
  return buildCaptureLocator(fingerprintBytes(record.bytes));
}

function readCaptureIdentity(locator: string): ReadIdentityOutcome {
  const parsed = parseMailCaptureLocator(locator);
  if (parsed.kind === "version-unknown") return { status: "version-unknown" };
  if (parsed.kind === "capture") {
    return { status: "ok", identity: `capture:${parsed.fingerprint.value}` };
  }
  return { status: "malformed" };
}

function captureIdentityOf(record: CaptureConformanceRecord): string {
  return `capture:${fingerprintBytes(record.bytes).value}`;
}

describe("extended ./ingestion declarations and connectorConformance", () => {
  test("exports feedIngestionDeclarations from ./ingestion matching package.json", () => {
    const pkgRaw: unknown = JSON.parse(
      readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
    );
    expect(pkgRaw).toMatchObject({
      exports: {
        "./ingestion": "./src/commands/source-locator-adapter.ts",
      },
    });
    expect(feedIngestionDeclarations.sources.compass).toEqual({
      channels: ["portal", "mail"],
      countName: { one: "notice", many: "notices" },
      locator: { identity: "source-id", versions: [1] },
    });
    expect(feedIngestionDeclarations.sources["compass-capture"]).toEqual({
      channels: ["capture"],
      countName: { one: "capture", many: "captures" },
      locator: { identity: "content", versions: [1] },
    });
    expect(feedIngestionDeclarations.kinds).toEqual({
      "feed-item": { text: false },
      attachment: { text: false },
      "mail-item": { text: false },
      "mail-attachment": { text: false },
      "captured-item": { text: false },
    });
  });

  test("passes connectorConformance for sources.compass Mail channel on read-only archive with zero writes", async () => {
    const root = createTempFolder("mail-source");
    const seeded = await seedUnifiedIngestionArchive(root);
    const beforeSnapshot = snapshotArchiveTree(seeded.outDir);
    expect(beforeSnapshot.length).toBeGreaterThan(0);

    const unreadableDir = join(root, "unreadable");
    mkdirSync(unreadableDir, { recursive: true });
    lockMode(unreadableDir, 0o000, 0o700);

    const liveResolver = sourceLocatorAdapter({ outputFolder: seeded.outDir });
    const unreachableResolver = sourceLocatorAdapter({
      outputFolder: unreadableDir,
    });

    const mailRecord: MailConformanceRecord = {
      kind: "mail",
      mailMessageId: seeded.mailId.value,
      subject: "Swimming Carnival",
    };
    const mimeRecord: MailConformanceRecord = {
      kind: "mail-attachment",
      mailMessageId: seeded.mailId.value,
      key: seeded.mimeKey,
      name: "carnival-map.pdf",
    };
    const downloadRecord: MailConformanceRecord = {
      kind: "mail-attachment",
      mailMessageId: seeded.mailId.value,
      key: seeded.downloadKey,
      name: "medical-form.pdf",
    };
    const feedRecord: MailConformanceRecord = {
      kind: "feed",
      feedItemId: seeded.textFeedId.value,
      title: "Library Hours",
    };
    const sharedPrefix = "a".repeat(80);
    const expectedMailText = [
      "Subject: Swimming Carnival",
      "From: School Office <compass@compass.email>",
      "Occurred: 2026-12-10T09:00:00.000Z",
      "",
      "Bring sunscreen and a hat.",
    ].join("\n");

    const subject: ConnectorConformanceSubject<MailConformanceRecord> = {
      source: "compass",
      declarations: feedIngestionDeclarations,
      summaryCounted: "counted",
      identityFixture: {
        kind: "source-id",
        sameIdentityEditedContent: {
          original: mailRecord,
          edited: { ...mailRecord, subject: "Swimming Carnival (Updated)" },
        },
      },
      makeLocator: makeMailRecordLocator,
      readIdentity: readMailIdentity,
      identityOf: mailIdentityOf,
      sourceReads: {
        first: [mailRecord, mimeRecord, downloadRecord, feedRecord],
        reorderedMoved: [feedRecord, downloadRecord, mimeRecord, mailRecord],
      },
      longPrefixRecords: {
        first: {
          kind: "mail",
          mailMessageId: `<${sharedPrefix}-1@example-vic.compass.education>`,
          subject: "Prefix A",
        },
        second: {
          kind: "mail",
          mailMessageId: `<${sharedPrefix}-2@example-vic.compass.education>`,
          subject: "Prefix B",
        },
      },
      recordedLocators: [
        {
          version: 1,
          locator: seeded.mailLocator,
          identity: mailIdentityOf(mailRecord),
        },
        {
          version: 1,
          locator: seeded.mimeLocator,
          identity: mailIdentityOf(mimeRecord),
        },
        {
          version: 1,
          locator: seeded.downloadLocator,
          identity: mailIdentityOf(downloadRecord),
        },
        {
          version: 1,
          locator: seeded.textFeedLocator,
          identity: mailIdentityOf(feedRecord),
        },
      ],
      sampleBatches: [seeded.mailBatch],
      resolver: {
        live: liveResolver,
        unreachable: unreachableResolver,
        existingLocator: seeded.mailLocator,
        expectedText: expectedMailText,
        deletedLocator: buildMailLocator(
          mustParseMailValue(
            MailMessageId.parse("<missing-999@example-vic.compass.education>"),
          ),
        ),
        unknownVersionLocator: "compass:mail/v2.ba",
      },
    };

    const findings = await withReadOnlyArchive(seeded.outDir, () =>
      connectorConformance(subject),
    );
    expect(findings).toEqual([]);
    expect(snapshotArchiveTree(seeded.outDir)).toEqual(beforeSnapshot);
  });

  test("passes connectorConformance for sources.compass-capture on read-only archive with zero writes", async () => {
    const root = createTempFolder("capture-source");
    const seeded = await seedUnifiedIngestionArchive(root);
    const beforeSnapshot = snapshotArchiveTree(seeded.outDir);

    const unreadableDir = join(root, "unreadable");
    mkdirSync(unreadableDir, { recursive: true });
    lockMode(unreadableDir, 0o000, 0o700);

    const liveResolver = sourceLocatorAdapter({ outputFolder: seeded.outDir });
    const unreachableResolver = sourceLocatorAdapter({
      outputFolder: unreadableDir,
    });

    const textRecord: CaptureConformanceRecord = {
      filePath: "/folder-a/choir.md",
      bytes: seeded.captureTextBytes,
    };
    const pdfRecord: CaptureConformanceRecord = {
      filePath: "/folder-a/uniform.pdf",
      bytes: seeded.capturePdfBytes,
    };
    const sharedPrefix = "b".repeat(120);

    const subject: ConnectorConformanceSubject<CaptureConformanceRecord> = {
      source: "compass-capture",
      declarations: feedIngestionDeclarations,
      summaryCounted: "counted",
      identityFixture: {
        kind: "content",
        identicalBytesAtDifferentPaths: {
          first: textRecord,
          second: {
            filePath: "/folder-b/renamed-choir.md",
            bytes: Buffer.from(seeded.captureTextBytes),
          },
        },
        distinctBytes: {
          first: textRecord,
          second: pdfRecord,
        },
      },
      makeLocator: makeCaptureRecordLocator,
      readIdentity: readCaptureIdentity,
      identityOf: captureIdentityOf,
      sourceReads: {
        first: [textRecord, pdfRecord],
        reorderedMoved: [pdfRecord, textRecord],
      },
      longPrefixRecords: {
        first: {
          filePath: "/prefix/first.txt",
          bytes: Buffer.from(`${sharedPrefix}1`, "utf8"),
        },
        second: {
          filePath: "/prefix/second.txt",
          bytes: Buffer.from(`${sharedPrefix}2`, "utf8"),
        },
      },
      recordedLocators: [
        {
          version: 1,
          locator: seeded.captureTextLocator,
          identity: captureIdentityOf(textRecord),
        },
      ],
      sampleBatches: [seeded.captureBatch],
      resolver: {
        live: liveResolver,
        unreachable: unreachableResolver,
        existingLocator: seeded.captureTextLocator,
        expectedText: seeded.captureText,
        deletedLocator: buildCaptureLocator(
          fingerprintBytes(Buffer.from("missing capture payload", "utf8")),
        ),
        unknownVersionLocator: "compass-capture:item/v2.ba",
      },
    };

    const findings = await withReadOnlyArchive(seeded.outDir, () =>
      connectorConformance(subject),
    );
    expect(findings).toEqual([]);
    expect(snapshotArchiveTree(seeded.outDir)).toEqual(beforeSnapshot);
  });
});
