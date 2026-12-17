import { join } from "node:path";
import type { CapturePayload } from "../capture/rules.ts";
import { IsoTimestamp } from "../feed/rules.ts";
import {
  buildStubTarget,
  checkArchiveBlob,
  checkCapturePreWrite,
  checkResolvedStubState,
} from "./ingestion-archive-check.ts";
import {
  maxArchiveJsonBytes,
  readPortalStubs,
} from "./ingestion-archive-records.ts";
import {
  checkArchiveFolderPath,
  readArchiveJson,
  storeArchivePayload,
  writeArchiveJson,
} from "./ingestion-archive-store.ts";
import type { CaptureSnapshotRecord } from "./ingestion-archive-window.ts";
import { parseCaptureSnapshot } from "./ingestion-archive-window.ts";
import type { ContentFingerprint, PortalStubId } from "../mail/rules.ts";
import { buildCaptureLocator } from "../mail/locator/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

export type StageCaptureInput =
  | {
      readonly kind: "resolve-stub";
      readonly stubId: PortalStubId;
      readonly payload: CapturePayload;
      readonly recordedAt: string;
    }
  | {
      readonly kind: "standalone";
      readonly title: string;
      readonly occurred: IsoTimestamp;
      readonly payload: CapturePayload;
      readonly recordedAt: string;
    };

type StageCaptureBlobResult = RuleCheck<{
  readonly blobPath: string;
  readonly written: boolean;
}>;

type StageCaptureCommitResult = RuleCheck<{
  readonly snapshotPath: string;
  readonly stubsPath: string | null;
}>;

export type StageCaptureActions = {
  readonly writeBlob: (
    operation: () => Promise<StageCaptureBlobResult>,
  ) => Promise<StageCaptureBlobResult>;
  readonly skipBlob: (reason: string) => Promise<void>;
  readonly commitArchive: (
    operation: () => Promise<StageCaptureCommitResult>,
  ) => Promise<StageCaptureCommitResult>;
  readonly skipCommit: (reason: string) => Promise<void>;
};

type StageCaptureOutcome = {
  readonly status: "staged" | "already-present";
  readonly mode: "resolve-stub" | "standalone";
  readonly locator: string;
  readonly fingerprint: ContentFingerprint;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly blobPath: string;
  readonly snapshotPath: string;
  readonly title: string;
  readonly occurred: string;
  readonly stubId?: string;
  readonly stubKind?: "news-stub" | "portal-download";
  readonly wroteBlob: boolean;
  readonly wroteSnapshot: boolean;
  readonly wroteStubs: boolean;
};

export type StageCaptureResult =
  | { readonly ok: true; readonly value: StageCaptureOutcome }
  | { readonly ok: false; readonly kind: "conflict"; readonly reason: string }
  | {
      readonly ok: false;
      readonly kind: "archive-error";
      readonly reason: string;
      readonly wroteAny: boolean;
    };

function archiveFailure(reason: string, wroteAny = false): StageCaptureResult {
  return { ok: false, kind: "archive-error", reason, wroteAny };
}

function conflictFailure(reason: string): StageCaptureResult {
  return { ok: false, kind: "conflict", reason };
}

async function runBlobAndCommit(options: {
  readonly outDir: string;
  readonly payload: CapturePayload;
  readonly relativeSegments: readonly string[];
  readonly fileName: string;
  readonly snapshotPayload: unknown;
  readonly stubsPayload: unknown;
  readonly hooks: StageCaptureActions | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly blobPath: string;
      readonly wroteBlob: boolean;
      readonly snapshotPath: string;
    }
  | {
      readonly ok: false;
      readonly kind: "archive-error";
      readonly reason: string;
      readonly wroteAny: boolean;
    }
> {
  const runBlob = (): Promise<StageCaptureBlobResult> =>
    storeArchivePayload({
      outDir: options.outDir,
      stagingPath: options.payload.path,
      expectedBytes: options.payload.sizeBytes,
      fingerprint: options.payload.fingerprint,
    });
  const committedBlob = options.hooks
    ? await options.hooks.writeBlob(runBlob)
    : await runBlob();
  if (!committedBlob.ok) {
    return {
      ok: false,
      kind: "archive-error",
      reason: committedBlob.reason,
      wroteAny: false,
    };
  }

  const runCommit = async (): Promise<StageCaptureCommitResult> => {
    const writtenSnapshot = await writeArchiveJson({
      outDir: options.outDir,
      relativeSegments: options.relativeSegments,
      fileName: options.fileName,
      payload: options.snapshotPayload,
      maxBytes: maxArchiveJsonBytes,
    });
    if (!writtenSnapshot.ok) return writtenSnapshot;
    if (options.stubsPayload === null) {
      return {
        ok: true,
        value: { snapshotPath: writtenSnapshot.value, stubsPath: null },
      };
    }
    const writtenStubs = await writeArchiveJson({
      outDir: options.outDir,
      relativeSegments: [],
      fileName: "portal-stubs.json",
      payload: options.stubsPayload,
      maxBytes: maxArchiveJsonBytes,
    });
    if (!writtenStubs.ok) return writtenStubs;
    return {
      ok: true,
      value: {
        snapshotPath: writtenSnapshot.value,
        stubsPath: writtenStubs.value,
      },
    };
  };
  const committedArchive = options.hooks
    ? await options.hooks.commitArchive(runCommit)
    : await runCommit();
  if (!committedArchive.ok) {
    return {
      ok: false,
      kind: "archive-error",
      reason: committedArchive.reason,
      wroteAny: true,
    };
  }
  return {
    ok: true,
    blobPath: committedBlob.value.blobPath,
    wroteBlob: committedBlob.value.written,
    snapshotPath: committedArchive.value.snapshotPath,
  };
}

async function stageStubResolution(
  outDir: string,
  input: Extract<StageCaptureInput, { readonly kind: "resolve-stub" }>,
  hooks: StageCaptureActions | undefined,
): Promise<StageCaptureResult> {
  const rootCheck = await checkArchiveFolderPath(outDir, []);
  if (rootCheck.kind === "error") return archiveFailure(rootCheck.reason);
  if (rootCheck.kind === "missing") {
    return conflictFailure(
      `Portal stub "${input.stubId.value}" was not found because portal-stubs.json does not exist in ${outDir}.`,
    );
  }
  const stubsPath = join(rootCheck.path, "portal-stubs.json");
  const loadedStubs = await readPortalStubs(stubsPath);
  if (!loadedStubs.ok) return archiveFailure(loadedStubs.reason);
  const stubIndex = loadedStubs.value.findIndex(
    (entry) => entry.stubId === input.stubId.value,
  );
  const existing = loadedStubs.value[stubIndex];
  if (existing === undefined) {
    return conflictFailure(
      `Portal stub "${input.stubId.value}" was not found in portal-stubs.json.`,
    );
  }
  const prepared = buildStubTarget(existing, input.payload, input.recordedAt);
  if (!prepared.ok) return archiveFailure(prepared.reason);
  const { locator, relativeSegments, fileName, title, snapshotPayload } =
    prepared.value;

  if (existing.state.status === "resolved") {
    if (existing.state.fingerprint !== input.payload.fingerprint.value) {
      return conflictFailure(
        `Portal stub "${existing.stubId}" is already resolved with ContentFingerprint ${existing.state.fingerprint}; refusing mismatched payload ${input.payload.fingerprint.value}.`,
      );
    }
    const expectedSizeBytes =
      existing.state.sizeBytes ?? input.payload.sizeBytes;
    const verified = await checkResolvedStubState({
      outDir,
      stub: existing,
      expectedSizeBytes,
      fingerprint: input.payload.fingerprint,
    });
    if (!verified.ok) return archiveFailure(verified.reason);
    await hooks?.skipBlob("Capture payload CAS blob is already present.");
    await hooks?.skipCommit(
      "Capture snapshot and Portal stub state are already present.",
    );
    return {
      ok: true,
      value: {
        status: "already-present",
        mode: "resolve-stub",
        locator,
        fingerprint: input.payload.fingerprint,
        contentType: existing.state.contentType ?? input.payload.contentType,
        sizeBytes: expectedSizeBytes,
        blobPath: verified.value.blobPath,
        snapshotPath: verified.value.snapshotPath,
        title,
        occurred: existing.occurred,
        stubId: existing.stubId,
        stubKind: existing.kind,
        wroteBlob: false,
        wroteSnapshot: false,
        wroteStubs: false,
      },
    };
  }

  const resolvedState = {
    status: "resolved" as const,
    fingerprint: input.payload.fingerprint.value,
    locator,
    contentType: input.payload.contentType,
    sizeBytes: input.payload.sizeBytes,
    resolvedAt: input.recordedAt,
  };
  const stubsPayload = {
    version: 1,
    stubs: loadedStubs.value.map((entry, index) =>
      index === stubIndex ? { ...entry, state: resolvedState } : entry,
    ),
  };
  const preWrite = await checkCapturePreWrite({
    outDir,
    fingerprint: input.payload.fingerprint,
    relativeSegments,
    fileName,
    snapshotPayload,
    stubsPath,
    stubsPayload,
  });
  if (!preWrite.ok) return archiveFailure(preWrite.reason);

  const committed = await runBlobAndCommit({
    outDir,
    payload: input.payload,
    relativeSegments,
    fileName,
    snapshotPayload,
    stubsPayload,
    hooks,
  });
  if (!committed.ok) return committed;

  return {
    ok: true,
    value: {
      status: "staged",
      mode: "resolve-stub",
      locator,
      fingerprint: input.payload.fingerprint,
      contentType: input.payload.contentType,
      sizeBytes: input.payload.sizeBytes,
      blobPath: committed.blobPath,
      snapshotPath: committed.snapshotPath,
      title,
      occurred: existing.occurred,
      stubId: existing.stubId,
      stubKind: existing.kind,
      wroteBlob: committed.wroteBlob,
      wroteSnapshot: true,
      wroteStubs: true,
    },
  };
}

async function checkExistingStandaloneCapture(options: {
  readonly outDir: string;
  readonly locator: string;
  readonly existingPath: string;
  readonly input: Extract<StageCaptureInput, { readonly kind: "standalone" }>;
  readonly hooks: StageCaptureActions | undefined;
}): Promise<StageCaptureResult | null> {
  const loaded = await readArchiveJson(
    options.existingPath,
    maxArchiveJsonBytes,
  );
  if (loaded.kind === "missing") return null;
  if (loaded.kind === "error") return archiveFailure(loaded.reason);
  const parsed = parseCaptureSnapshot(loaded.value, options.existingPath);
  if (!parsed.ok) return archiveFailure(parsed.reason);
  const parsedOccurred = IsoTimestamp.parse(parsed.value.occurred);
  const sameInstant =
    parsedOccurred.ok &&
    parsedOccurred.value.epochMs === options.input.occurred.epochMs;
  if (parsed.value.title !== options.input.title || !sameInstant) {
    return conflictFailure(
      `Captured item for ContentFingerprint ${options.input.payload.fingerprint.value} already exists with title "${parsed.value.title}" and occurred "${parsed.value.occurred}"; refusing conflicting metadata.`,
    );
  }
  const blobCheck = await checkArchiveBlob(
    options.outDir,
    options.input.payload.fingerprint,
    parsed.value.sizeBytes,
    `existing Captured item ${options.locator}`,
  );
  if (!blobCheck.ok) return archiveFailure(blobCheck.reason);
  await options.hooks?.skipBlob("Capture payload CAS blob is already present.");
  await options.hooks?.skipCommit("Capture snapshot is already present.");
  return {
    ok: true,
    value: {
      status: "already-present",
      mode: "standalone",
      locator: options.locator,
      fingerprint: options.input.payload.fingerprint,
      contentType: parsed.value.contentType,
      sizeBytes: parsed.value.sizeBytes,
      blobPath: blobCheck.value,
      snapshotPath: options.existingPath,
      title: parsed.value.title,
      occurred: parsed.value.occurred,
      wroteBlob: false,
      wroteSnapshot: false,
      wroteStubs: false,
    },
  };
}

async function stageStandaloneCapture(
  outDir: string,
  input: Extract<StageCaptureInput, { readonly kind: "standalone" }>,
  hooks: StageCaptureActions | undefined,
): Promise<StageCaptureResult> {
  const locator = buildCaptureLocator(input.payload.fingerprint);
  const fileName = `${input.payload.fingerprint.value}.json`;
  const relativeSegments = ["snapshots", "capture"] as const;
  const captureDirCheck = await checkArchiveFolderPath(
    outDir,
    relativeSegments,
  );
  if (captureDirCheck.kind === "error") {
    return archiveFailure(captureDirCheck.reason);
  }
  if (captureDirCheck.kind === "ok") {
    const existingResult = await checkExistingStandaloneCapture({
      outDir,
      locator,
      existingPath: join(captureDirCheck.path, fileName),
      input,
      hooks,
    });
    if (existingResult !== null) return existingResult;
  }

  const snapshot: CaptureSnapshotRecord = {
    version: 1,
    kind: "captured-item",
    locator,
    title: input.title,
    occurred: input.occurred.value,
    contentType: input.payload.contentType,
    sizeBytes: input.payload.sizeBytes,
    fingerprint: input.payload.fingerprint.value,
    recordedAt: input.recordedAt,
  };
  const snapshotCheck = parseCaptureSnapshot(
    snapshot,
    join(outDir, ...relativeSegments, fileName),
  );
  if (!snapshotCheck.ok) return archiveFailure(snapshotCheck.reason);
  const preWrite = await checkCapturePreWrite({
    outDir,
    fingerprint: input.payload.fingerprint,
    relativeSegments,
    fileName,
    snapshotPayload: snapshot,
    stubsPath: null,
    stubsPayload: null,
  });
  if (!preWrite.ok) return archiveFailure(preWrite.reason);

  const committed = await runBlobAndCommit({
    outDir,
    payload: input.payload,
    relativeSegments,
    fileName,
    snapshotPayload: snapshot,
    stubsPayload: null,
    hooks,
  });
  if (!committed.ok) return committed;

  return {
    ok: true,
    value: {
      status: "staged",
      mode: "standalone",
      locator,
      fingerprint: input.payload.fingerprint,
      contentType: input.payload.contentType,
      sizeBytes: input.payload.sizeBytes,
      blobPath: committed.blobPath,
      snapshotPath: committed.snapshotPath,
      title: input.title,
      occurred: input.occurred.value,
      wroteBlob: committed.wroteBlob,
      wroteSnapshot: true,
      wroteStubs: false,
    },
  };
}

export async function stageArchiveCapture(
  outDir: string,
  input: StageCaptureInput,
  hooks?: StageCaptureActions,
): Promise<StageCaptureResult> {
  if (input.kind === "resolve-stub") {
    return stageStubResolution(outDir, input, hooks);
  }
  return stageStandaloneCapture(outDir, input, hooks);
}
