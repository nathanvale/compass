import { createHash } from "node:crypto";
import { chmodSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectorConformanceSubject } from "agent-wiki-core/connector-kit";
import type { OriginalResolver } from "agent-wiki-core/ingestion";
import type { CompassRecordFixture } from "./feed-ingestion-fixture.ts";
import {
  attachment501,
  buildConformanceSubject,
  expectedPdfSha256,
  feed101,
  makeAttachment,
  makeCompassLocator,
  rawBinaryPdfBytes,
  sharedLongPrefix,
} from "./feed-ingestion-fixture.ts";

export const expectedAttachment501Text = [
  "Archived Compass Attachment",
  "attachmentId: 501",
  "feedItemId: 101",
  "fileName: 501-permission-slip.pdf",
  "archivePath: 101/501-permission-slip.pdf",
  `sizeBytes: ${String(rawBinaryPdfBytes.byteLength)}`,
  `sha256: ${expectedPdfSha256}`,
].join("\n");

function compareEntryNames(
  left: { readonly name: string },
  right: { readonly name: string },
): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function collectArchivePaths(root: string): {
  readonly directories: string[];
  readonly entries: string[];
} {
  const directories: string[] = [];
  const entries: string[] = [];
  const visit = (current: string): void => {
    directories.push(current);
    const children = readdirSync(current, { withFileTypes: true }).sort(
      compareEntryNames,
    );
    for (const child of children) {
      const childPath = join(current, child.name);
      if (child.isDirectory()) {
        visit(childPath);
      } else {
        entries.push(childPath);
      }
    }
  };
  visit(root);
  return { directories, entries };
}

export function snapshotArchiveTree(root: string): string[] {
  const rows: string[] = [];
  const visit = (current: string, prefix: string): void => {
    const children = readdirSync(current, { withFileTypes: true }).sort(
      compareEntryNames,
    );
    for (const child of children) {
      const relativePath =
        prefix.length === 0 ? child.name : `${prefix}/${child.name}`;
      const childPath = join(current, child.name);
      if (child.isDirectory()) {
        rows.push(`dir:${relativePath}`);
        visit(childPath, relativePath);
      } else if (child.isSymbolicLink()) {
        rows.push(`link:${relativePath}`);
      } else {
        const bytes = readFileSync(childPath);
        const digest = createHash("sha256").update(bytes).digest("hex");
        rows.push(
          `entry:${relativePath}:${String(bytes.byteLength)}:${digest}`,
        );
      }
    }
  };
  visit(root, "");
  return rows;
}

export async function withReadOnlyArchive<T>(
  outDir: string,
  run: () => Promise<T>,
): Promise<T> {
  const { directories, entries } = collectArchivePaths(outDir);
  for (const entryPath of entries) chmodSync(entryPath, 0o400);
  for (const dirPath of [...directories].reverse()) chmodSync(dirPath, 0o500);
  try {
    return await run();
  } finally {
    for (const dirPath of directories) {
      try {
        chmodSync(dirPath, 0o700);
      } catch {
        void 0;
      }
    }
    for (const entryPath of entries) {
      try {
        chmodSync(entryPath, 0o600);
      } catch {
        void 0;
      }
    }
  }
}

export function buildAttachmentConformanceSubject(options: {
  readonly sampleBatches: readonly [unknown, ...unknown[]];
  readonly live: OriginalResolver;
  readonly unreachable: OriginalResolver;
}): ConnectorConformanceSubject<CompassRecordFixture> {
  return buildConformanceSubject({
    sampleBatches: options.sampleBatches,
    live: options.live,
    unreachable: options.unreachable,
    existingLocator: "compass:attachment/v1.bguydc",
    expectedText: expectedAttachment501Text,
    deletedLocator: makeCompassLocator({
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: makeAttachment({
        attachmentId: 888888,
        name: "missing.pdf",
      }),
    }),
    unknownVersionLocator: "compass:attachment/v2.ba",
    identityOriginal: {
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: attachment501,
    },
    identityEdited: {
      kind: "attachment",
      feedItemId: 101,
      occurred: "2026-12-11T09:00:00Z",
      attachment: makeAttachment({
        attachmentId: 501,
        name: "permission-slip-renamed.pdf",
      }),
    },
    longPrefixFirst: {
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: makeAttachment({
        attachmentId: 200000000000001,
        name: `${sharedLongPrefix}A.pdf`,
      }),
    },
    longPrefixSecond: {
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: makeAttachment({
        attachmentId: 200000000000002,
        name: `${sharedLongPrefix}B.pdf`,
      }),
    },
  });
}
