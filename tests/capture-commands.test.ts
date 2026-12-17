import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { checkBatch, opaqueCode } from "agent-wiki-core/ingestion";
import { buildCli } from "../src/commands.ts";
import { feedIngestionDeclarations } from "../src/feed/rules.ts";
import { readRuleRecord } from "../src/portal/rules.ts";
import {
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

function collectBatchFiles(root: string): readonly string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
        if (
          readRuleRecord(parsed, "version") === 1 &&
          Array.isArray(readRuleRecord(parsed, "items")) &&
          readRuleRecord(parsed, "window") !== undefined
        ) {
          found.push(full);
        }
      }
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

function independentCaptureLocator(payload: Buffer): string {
  const digest = createHash("sha256").update(payload).digest();
  const encoded = opaqueCode(digest);
  if (!encoded.ok) throw new Error("Independent oracle opaqueCode failed.");
  return `compass-capture:item/v1.${encoded.code}`;
}

function buildOfflineCaptureCli(root: string, maxBatchItems?: number) {
  return buildCli({
    configFolder: { ok: false, reason: "No config folder required offline." },
    stateFolder: { ok: true, value: join(root, "state") },
    probeSession: unusedMailPortalProbe,
    clock: () => Date.parse("2025-12-17T09:00:00.000Z"),
    ...(maxBatchItems === undefined ? {} : { maxBatchItems }),
  });
}

describe("Capture standalone staging and Capture export (AC-09)", () => {
  test("capture stubs, capture add (fail-fast + standalone + conflict), and capture export work 100% offline with zero BatchV1 written on add", async () => {
    const root = createTempFolder("compass-33-standalone-");
    const outDir = join(root, "archive");
    const batchOut = join(root, "capture-batch.json");
    const cli = buildOfflineCaptureCli(root);

    const missingDirRun = await runMailEnvelope(cli, [
      "capture",
      "stubs",
      "--out-dir",
      outDir,
    ]);
    expect(missingDirRun.exitCode, JSON.stringify(missingDirRun.result)).toBe(
      3,
    );
    expect(missingDirRun.result.causeCode).toBe("DOMAIN_COMPASS_PATH_REFUSED");
    expect(missingDirRun.result.repairAction).toContain("--out-dir");

    const validPdf = join(root, "camp-notes.pdf");
    const pdfBytes = Buffer.from("%PDF-1.7\nCamp packing list 2025\n");
    writeFileSync(validPdf, pdfBytes);

    const missingMode = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      validPdf,
      "--out-dir",
      outDir,
    ]);
    expect(missingMode.exitCode, JSON.stringify(missingMode.result)).toBe(3);
    expect(missingMode.result.causeCode).toBe("DOMAIN_COMPASS_CAPTURE_REFUSED");

    const combinedFlags = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      validPdf,
      "--out-dir",
      outDir,
      "--stub-id",
      "news-123",
      "--title",
      "Camp Notes",
      "--occurred",
      "2025-12-15T10:00:00.000Z",
    ]);
    expect(combinedFlags.exitCode, JSON.stringify(combinedFlags.result)).toBe(
      3,
    );
    expect(combinedFlags.result.causeCode).toBe(
      "DOMAIN_COMPASS_CAPTURE_REFUSED",
    );

    const partialStandalone = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      validPdf,
      "--out-dir",
      outDir,
      "--title",
      "Camp Notes",
    ]);
    expect(
      partialStandalone.exitCode,
      JSON.stringify(partialStandalone.result),
    ).toBe(3);
    expect(partialStandalone.result.causeCode).toBe(
      "DOMAIN_COMPASS_CAPTURE_REFUSED",
    );
    expect(existsSync(outDir)).toBe(false);

    const staged = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      validPdf,
      "--out-dir",
      outDir,
      "--title",
      "Camp Packing List",
      "--occurred",
      "2025-12-15T10:00:00.000Z",
    ]);
    expect(staged.exitCode, JSON.stringify(staged.result)).toBe(0);
    const expectedLocator = independentCaptureLocator(pdfBytes);
    const expectedSha = createHash("sha256").update(pdfBytes).digest("hex");
    expect(readRuleRecord(staged.result.data, "status")).toBe("staged");
    expect(readRuleRecord(staged.result.data, "locator")).toBe(expectedLocator);
    expect(readRuleRecord(staged.result.data, "fingerprint")).toBe(expectedSha);
    expect(collectBatchFiles(outDir)).toEqual([]);

    const blobPath = join(outDir, "blobs", "sha256", expectedSha);
    expect(lstatSync(blobPath).mode & 0o777).toBe(0o600);
    expect(
      createHash("sha256").update(readFileSync(blobPath)).digest("hex"),
    ).toBe(expectedSha);

    const replay = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      validPdf,
      "--out-dir",
      outDir,
      "--title",
      "Camp Packing List",
      "--occurred",
      "2025-12-15T10:00:00.000Z",
    ]);
    expect(replay.exitCode, JSON.stringify(replay.result)).toBe(0);
    expect(readRuleRecord(replay.result.data, "status")).toBe(
      "already-present",
    );

    const titleConflictRan = await runInProcess(
      cli.contract,
      cli.setup,
    )([
      "capture",
      "add",
      "--file",
      validPdf,
      "--out-dir",
      outDir,
      "--title",
      "Different Title",
      "--occurred",
      "2025-12-15T10:00:00.000Z",
    ]);
    expect(titleConflictRan.kind).toBe("envelope");
    if (titleConflictRan.kind !== "envelope") return;
    expect(
      titleConflictRan.exitCode,
      JSON.stringify(titleConflictRan.envelope),
    ).toBe(3);
    expect(titleConflictRan.envelope.result.causeCode).toBe(
      "DOMAIN_COMPASS_CAPTURE_CONFLICT",
    );
    expect(titleConflictRan.envelope.message).toContain(
      "snapshots/capture/<fingerprint>.json",
    );
    expect(titleConflictRan.envelope.message).toContain("--title");
    expect(titleConflictRan.envelope.message).toContain("--occurred");
    expect(titleConflictRan.envelope.message).not.toContain(
      "compass capture stubs",
    );

    const occurredConflict = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      validPdf,
      "--out-dir",
      outDir,
      "--title",
      "Camp Packing List",
      "--occurred",
      "2025-12-16T10:00:00.000Z",
    ]);
    expect(
      occurredConflict.exitCode,
      JSON.stringify(occurredConflict.result),
    ).toBe(3);
    expect(occurredConflict.result.causeCode).toBe(
      "DOMAIN_COMPASS_CAPTURE_CONFLICT",
    );

    const snapshotPath = join(
      outDir,
      "snapshots",
      "capture",
      `${expectedSha}.json`,
    );
    const snapshotOnDisk: unknown = JSON.parse(
      readFileSync(snapshotPath, "utf8"),
    );
    expect(readRuleRecord(snapshotOnDisk, "title")).toBe("Camp Packing List");
    expect(readRuleRecord(snapshotOnDisk, "occurred")).toBe(
      "2025-12-15T10:00:00.000Z",
    );

    const outOfWindowPdf = join(root, "old-note.pdf");
    writeFileSync(outOfWindowPdf, Buffer.from("%PDF-1.7\nOld 2024 note\n"));
    const oldStaged = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      outOfWindowPdf,
      "--out-dir",
      outDir,
      "--title",
      "Old Note",
      "--occurred",
      "2024-01-10T10:00:00.000Z",
    ]);
    expect(oldStaged.exitCode, JSON.stringify(oldStaged.result)).toBe(0);

    const exported = await runMailEnvelope(cli, [
      "capture",
      "export",
      "--since",
      "2025-12-14T00:00:00Z",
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
      "--store-epoch",
      "2",
    ]);
    expect(exported.exitCode, JSON.stringify(exported.result)).toBe(0);
    expect(readRuleRecord(exported.result.data, "exportedCount")).toBe(1);

    const rawBatch: unknown = JSON.parse(readFileSync(batchOut, "utf8"));
    const checked = checkBatch(rawBatch, feedIngestionDeclarations);
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.source).toBe("compass-capture");
    expect(Number(checked.value.storeEpoch)).toBe(2);
    expect(checked.value.items).toHaveLength(1);
    const item = checked.value.items[0];
    expect(item?.kind).toBe("captured-item");
    expect(item?.channel).toBe("capture");
    expect(item?.locator).toBe(expectedLocator);
    expect(item?.id).toBe(
      `capture-${expectedLocator.slice("compass-capture:item/v1.".length)}`,
    );
    expect(item?.occurred).toBe("2025-12-15T10:00:00.000Z");
    expect(item?.text).toBeUndefined();
    expect(
      feedIngestionDeclarations.sources["compass-capture"]?.countName,
    ).toEqual({ one: "capture", many: "captures" });
  });

  test("capture export refuses --batch-out inside --out-dir, enforces maxBatchItems truncation, and capture stubs refuses symlink --out-dir", async () => {
    const root = createTempFolder("compass-33-guards-");
    const outDir = join(root, "archive");
    mkdirSync(outDir, { mode: 0o700 });
    const symlinkDir = join(root, "archive-link");
    symlinkSync(outDir, symlinkDir);

    const cli = buildOfflineCaptureCli(root, 1);

    const symlinkStubs = await runMailEnvelope(cli, [
      "capture",
      "stubs",
      "--out-dir",
      symlinkDir,
    ]);
    expect(symlinkStubs.exitCode, JSON.stringify(symlinkStubs.result)).toBe(3);
    expect(symlinkStubs.result.causeCode).toBe("DOMAIN_COMPASS_PATH_REFUSED");

    const insideBatch = await runMailEnvelope(cli, [
      "capture",
      "export",
      "--since",
      "2025-12-15T00:00:00Z",
      "--until",
      "2025-12-17T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      join(outDir, "nested.json"),
    ]);
    expect(insideBatch.exitCode, JSON.stringify(insideBatch.result)).toBe(3);
    expect(insideBatch.result.causeCode).toBe("DOMAIN_COMPASS_PATH_REFUSED");

    const doc1 = join(root, "doc1.pdf");
    const doc2 = join(root, "doc2.pdf");
    writeFileSync(doc1, Buffer.from("%PDF-1.7\nFirst capture\n"));
    writeFileSync(doc2, Buffer.from("%PDF-1.7\nSecond capture\n"));
    const add1 = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      doc1,
      "--out-dir",
      outDir,
      "--title",
      "First",
      "--occurred",
      "2025-12-16T01:00:00.000Z",
    ]);
    expect(add1.exitCode, JSON.stringify(add1.result)).toBe(0);
    const add2 = await runMailEnvelope(cli, [
      "capture",
      "add",
      "--file",
      doc2,
      "--out-dir",
      outDir,
      "--title",
      "Second",
      "--occurred",
      "2025-12-16T02:00:00.000Z",
    ]);
    expect(add2.exitCode, JSON.stringify(add2.result)).toBe(0);

    const truncated = await runMailEnvelope(cli, [
      "capture",
      "export",
      "--since",
      "2025-12-15T00:00:00Z",
      "--until",
      "2025-12-17T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      join(root, "truncated.json"),
    ]);
    expect(truncated.exitCode, JSON.stringify(truncated.result)).toBe(3);
    expect(truncated.result.causeCode).toBe("DOMAIN_COMPASS_WINDOW_TRUNCATED");
    expect(existsSync(join(root, "truncated.json"))).toBe(false);
  });
});
