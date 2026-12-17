import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { captureContentTypes } from "../capture/rules.ts";
import { IsoTimestamp } from "../feed/rules.ts";
import {
  checkArchiveBlob,
  checkResolvedStubArchive,
} from "./ingestion-archive-check.ts";
import type { PortalStubEntry } from "./ingestion-archive-records.ts";
import {
  maxArchiveJsonBytes,
  readPortalStubs,
} from "./ingestion-archive-records.ts";
import {
  checkArchiveFolderPath,
  readArchiveJson,
} from "./ingestion-archive-store.ts";
import { readCauseCode } from "../portal/rules.ts";
import { ContentFingerprint, MailMessageId } from "../mail/rules.ts";
import type { ResolvedStubExportItem } from "../mail/locator/rules.ts";
import { buildCaptureLocator } from "../mail/locator/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";
import { FeedItemId, readRuleRecord } from "../portal/rules.ts";

export type CaptureSnapshotRecord = {
  readonly version: 1;
  readonly kind: "captured-item";
  readonly locator: string;
  readonly title: string;
  readonly occurred: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fingerprint: string;
  readonly recordedAt: string;
};

const controlCharacterPattern = /\p{Cc}/u;

export function parseCaptureSnapshot(
  raw: unknown,
  snapshotPath: string,
): RuleCheck<CaptureSnapshotRecord> {
  const version = readRuleRecord(raw, "version");
  const kind = readRuleRecord(raw, "kind");
  const locator = readRuleRecord(raw, "locator");
  const title = readRuleRecord(raw, "title");
  const occurred = readRuleRecord(raw, "occurred");
  const contentType = readRuleRecord(raw, "contentType");
  const sizeBytes = readRuleRecord(raw, "sizeBytes");
  const fingerprint = ContentFingerprint.parse(
    readRuleRecord(raw, "fingerprint"),
  );
  const occurredCheck = IsoTimestamp.parse(occurred);
  const recordedAtCheck = IsoTimestamp.parse(readRuleRecord(raw, "recordedAt"));
  const titleValid =
    typeof title === "string" &&
    title.length > 0 &&
    title === title.trim() &&
    !controlCharacterPattern.test(title);
  if (
    version !== 1 ||
    kind !== "captured-item" ||
    typeof locator !== "string" ||
    !titleValid ||
    !occurredCheck.ok ||
    typeof contentType !== "string" ||
    !captureContentTypes.has(contentType) ||
    typeof sizeBytes !== "number" ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    !fingerprint.ok ||
    !recordedAtCheck.ok ||
    basename(snapshotPath) !== `${fingerprint.value.value}.json` ||
    locator !== buildCaptureLocator(fingerprint.value)
  ) {
    return {
      ok: false,
      reason: `Archive capture snapshot at ${snapshotPath} is corrupt or unsupported. Repair: inspect or remove the corrupt snapshot and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      version: 1,
      kind: "captured-item",
      locator,
      title,
      occurred: occurredCheck.value.value,
      contentType,
      sizeBytes,
      fingerprint: fingerprint.value.value,
      recordedAt: recordedAtCheck.value.value,
    },
  };
}

async function loadArchivePortalStubs(
  outDir: string,
): Promise<RuleCheck<readonly PortalStubEntry[]>> {
  const rootCheck = await checkArchiveFolderPath(outDir, []);
  if (rootCheck.kind === "missing") return { ok: true, value: [] };
  if (rootCheck.kind === "error") {
    return { ok: false, reason: rootCheck.reason };
  }
  return readPortalStubs(join(rootCheck.path, "portal-stubs.json"));
}

function convertResolvedStub(
  stub: PortalStubEntry,
  window: { readonly effectiveSinceMs: number; readonly untilMs: number },
): RuleCheck<ResolvedStubExportItem | null> {
  if (stub.state.status !== "resolved") return { ok: true, value: null };
  const occurred = IsoTimestamp.parse(stub.occurred);
  if (!occurred.ok) {
    return {
      ok: false,
      reason: `Resolved Portal stub "${stub.stubId}" has invalid occurred timestamp: ${occurred.reason}`,
    };
  }
  if (
    occurred.value.epochMs < window.effectiveSinceMs ||
    occurred.value.epochMs >= window.untilMs
  ) {
    return { ok: true, value: null };
  }
  if (stub.kind === "news-stub") {
    const feedId = FeedItemId.parse(stub.feedItemId);
    if (!feedId.ok) {
      return {
        ok: false,
        reason: `Resolved Portal stub "${stub.stubId}" has invalid feedItemId: ${feedId.reason}`,
      };
    }
    return {
      ok: true,
      value: {
        kind: "news-stub",
        feedItemId: feedId.value,
        occurred: occurred.value.value,
      },
    };
  }
  const mailMessageId = MailMessageId.parse(stub.mailMessageId);
  if (!mailMessageId.ok) {
    return {
      ok: false,
      reason: `Resolved Portal stub "${stub.stubId}" has invalid mailMessageId: ${mailMessageId.reason}`,
    };
  }
  return {
    ok: true,
    value: {
      kind: "portal-download",
      mailMessageId: mailMessageId.value,
      downloadUuid: stub.downloadUuid.toLowerCase(),
      occurred: occurred.value.value,
    },
  };
}

export async function listArchiveStubs(
  outDir: string,
  options: { readonly filter: "open-only" | "all" },
): Promise<RuleCheck<readonly PortalStubEntry[]>> {
  const loaded = await loadArchivePortalStubs(outDir);
  if (!loaded.ok || options.filter === "all") return loaded;
  return {
    ok: true,
    value: loaded.value.filter((stub) => stub.state.status === "open"),
  };
}

async function resolveArchiveBlobsDir(
  outDir: string,
  label: string,
): Promise<RuleCheck<string>> {
  const blobsCheck = await checkArchiveFolderPath(outDir, ["blobs", "sha256"]);
  if (blobsCheck.kind === "ok") return { ok: true, value: blobsCheck.path };
  return {
    ok: false,
    reason:
      blobsCheck.kind === "error"
        ? blobsCheck.reason
        : `CAS blobs directory blobs/sha256 is missing for ${label}.`,
  };
}

export async function listArchiveResolvedStubs(
  outDir: string,
  window: { readonly effectiveSinceMs: number; readonly untilMs: number },
): Promise<RuleCheck<readonly ResolvedStubExportItem[]>> {
  const loaded = await loadArchivePortalStubs(outDir);
  if (!loaded.ok) return loaded;
  const items: ResolvedStubExportItem[] = [];
  let blobsDir: string | null = null;
  for (const stub of loaded.value) {
    if (stub.state.status !== "resolved") continue;
    const converted = convertResolvedStub(stub, window);
    if (!converted.ok) return converted;
    if (converted.value === null) continue;
    if (blobsDir === null) {
      const blobsCheck = await resolveArchiveBlobsDir(
        outDir,
        `resolved Portal stub "${stub.stubId}"`,
      );
      if (!blobsCheck.ok) return blobsCheck;
      blobsDir = blobsCheck.value;
    }
    const verified = await checkResolvedStubArchive({
      outDir,
      blobsDir,
      stubId: stub.stubId,
      fingerprint: stub.state.fingerprint,
      expectedSizeBytes: stub.state.sizeBytes,
      item: converted.value,
    });
    if (!verified.ok) return verified;
    items.push(converted.value);
  }
  return { ok: true, value: items };
}

async function readOneCaptureSnapshot(
  entryPath: string,
  window: { readonly effectiveSinceMs: number; readonly untilMs: number },
): Promise<RuleCheck<CaptureSnapshotRecord | null>> {
  const loaded = await readArchiveJson(entryPath, maxArchiveJsonBytes);
  if (loaded.kind === "missing") {
    return {
      ok: false,
      reason: `Capture snapshot ${entryPath} disappeared during export scan. Repair: verify archive stability and retry.`,
    };
  }
  if (loaded.kind === "error") return { ok: false, reason: loaded.reason };
  const parsed = parseCaptureSnapshot(loaded.value, entryPath);
  if (!parsed.ok) return parsed;
  const occurred = IsoTimestamp.parse(parsed.value.occurred);
  if (!occurred.ok) {
    return {
      ok: false,
      reason: `Archive capture snapshot at ${entryPath} has invalid occurred timestamp.`,
    };
  }
  const inWindow =
    occurred.value.epochMs >= window.effectiveSinceMs &&
    occurred.value.epochMs < window.untilMs;
  return { ok: true, value: inWindow ? parsed.value : null };
}

async function readVerifiedCaptureItem(
  outDir: string,
  entryPath: string,
  window: { readonly effectiveSinceMs: number; readonly untilMs: number },
): Promise<RuleCheck<CaptureSnapshotRecord | null>> {
  const item = await readOneCaptureSnapshot(entryPath, window);
  if (!item.ok || item.value === null) return item;
  const fingerprint = ContentFingerprint.parse(item.value.fingerprint);
  if (!fingerprint.ok) return fingerprint;
  const blobCheck = await checkArchiveBlob(
    outDir,
    fingerprint.value,
    item.value.sizeBytes,
    `Captured item ${item.value.locator}`,
  );
  if (!blobCheck.ok) return blobCheck;
  return item;
}

export async function listArchiveCapturedItems(
  outDir: string,
  window: { readonly effectiveSinceMs: number; readonly untilMs: number },
): Promise<RuleCheck<readonly CaptureSnapshotRecord[]>> {
  const captureDir = await checkArchiveFolderPath(outDir, [
    "snapshots",
    "capture",
  ]);
  if (captureDir.kind === "missing") return { ok: true, value: [] };
  if (captureDir.kind === "error") {
    return { ok: false, reason: captureDir.reason };
  }
  let names: string[];
  try {
    names = (await readdir(captureDir.path)).sort();
  } catch (error) {
    return {
      ok: false,
      reason: `Could not read capture snapshots directory ${captureDir.path} (${readCauseCode(error)}).`,
    };
  }
  const items: CaptureSnapshotRecord[] = [];
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    const item = await readVerifiedCaptureItem(
      outDir,
      join(captureDir.path, name),
      window,
    );
    if (!item.ok) return item;
    if (item.value !== null) items.push(item.value);
  }
  return { ok: true, value: items };
}
