import { join } from "node:path";
import type { CapturePayload } from "./capture-payload.ts";
import type { IsoTimestamp } from "./feed-export.ts";
import { buildFeedLocator } from "./feed-export.ts";
import type {
  MailAttachmentSnapshotRecord,
  PortalStubEntry,
} from "./ingestion-archive-records.ts";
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
import type { ContentFingerprint, PortalStubId } from "./mail-config.ts";
import { MailMessageId } from "./mail-config.ts";
import {
  buildCaptureLocator,
  buildMailAttachmentLocator,
  buildMailAttachmentSnapshotId,
} from "./mail-locator.ts";
import { redactedMailText } from "./mail-policy.ts";
import type { RuleCheck } from "./rules.ts";
import { FeedItemId } from "./rules.ts";

type FeedCaptureSnapshotRecord = {
  readonly version: 1;
  readonly kind: "feed-item";
  readonly locator: string;
  readonly feedItemId: number;
  readonly stubId: string;
  readonly mailMessageId: string;
  readonly schoolId: string;
  readonly title: string;
  readonly occurred: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fingerprint: string;
  readonly recordedAt: string;
};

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

type PreparedStubTarget = {
  readonly locator: string;
  readonly relativeSegments: readonly string[];
  readonly fileName: string;
  readonly title: string;
  readonly snapshotPayload:
    | FeedCaptureSnapshotRecord
    | MailAttachmentSnapshotRecord;
};

function prepareStubTarget(
  stub: PortalStubEntry,
  payload: CapturePayload,
  recordedAt: string,
): RuleCheck<PreparedStubTarget> {
  if (stub.kind === "news-stub") {
    const feedId = FeedItemId.parse(stub.feedItemId);
    if (!feedId.ok) {
      return {
        ok: false,
        reason: `Portal stub "${stub.stubId}" has invalid feedItemId: ${feedId.reason}`,
      };
    }
    const locator = buildFeedLocator(feedId.value);
    const snapshotPayload: FeedCaptureSnapshotRecord = {
      version: 1,
      kind: "feed-item",
      locator,
      feedItemId: feedId.value.value,
      stubId: stub.stubId,
      mailMessageId: stub.mailMessageId,
      schoolId: stub.schoolId,
      title: stub.title,
      occurred: stub.occurred,
      contentType: payload.contentType,
      sizeBytes: payload.sizeBytes,
      fingerprint: payload.fingerprint.value,
      recordedAt,
    };
    return {
      ok: true,
      value: {
        locator,
        relativeSegments: ["snapshots", "feed"],
        fileName: `${String(feedId.value.value)}.json`,
        title: stub.title,
        snapshotPayload,
      },
    };
  }
  const mailMessageId = MailMessageId.parse(stub.mailMessageId);
  if (!mailMessageId.ok) {
    return {
      ok: false,
      reason: `Portal stub "${stub.stubId}" has invalid mailMessageId: ${mailMessageId.reason}`,
    };
  }
  const key = {
    kind: "portal-download" as const,
    downloadUuid: stub.downloadUuid.toLowerCase(),
  };
  const locator = buildMailAttachmentLocator(mailMessageId.value, key);
  const snapshotPayload: MailAttachmentSnapshotRecord = {
    version: 1,
    kind: "mail-attachment",
    locator,
    parentLocator: stub.parentMailLocator,
    mailMessageId: mailMessageId.value.value,
    attachmentKey: key,
    name: redactedMailText(stub.name),
    contentType: payload.contentType,
    sizeBytes: payload.sizeBytes,
    fingerprint: payload.fingerprint.value,
    occurred: stub.occurred,
  };
  return {
    ok: true,
    value: {
      locator,
      relativeSegments: ["snapshots", "mail-attachment"],
      fileName: `${buildMailAttachmentSnapshotId(mailMessageId.value, key)}.json`,
      title: stub.name,
      snapshotPayload,
    },
  };
}

async function commitBlobAndSnapshot(options: {
  readonly outDir: string;
  readonly payload: CapturePayload;
  readonly relativeSegments: readonly string[];
  readonly fileName: string;
  readonly snapshotPayload: unknown;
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
  const committedBlob = await storeArchivePayload({
    outDir: options.outDir,
    stagingPath: options.payload.path,
    expectedBytes: options.payload.sizeBytes,
    fingerprint: options.payload.fingerprint,
  });
  if (!committedBlob.ok) {
    return {
      ok: false,
      kind: "archive-error",
      reason: committedBlob.reason,
      wroteAny: false,
    };
  }
  const writtenSnapshot = await writeArchiveJson({
    outDir: options.outDir,
    relativeSegments: options.relativeSegments,
    fileName: options.fileName,
    payload: options.snapshotPayload,
    maxBytes: maxArchiveJsonBytes,
  });
  if (!writtenSnapshot.ok) {
    return {
      ok: false,
      kind: "archive-error",
      reason: writtenSnapshot.reason,
      wroteAny: committedBlob.value.written,
    };
  }
  return {
    ok: true,
    blobPath: committedBlob.value.blobPath,
    wroteBlob: committedBlob.value.written,
    snapshotPath: writtenSnapshot.value,
  };
}

function archiveFailure(reason: string, wroteAny = false): StageCaptureResult {
  return { ok: false, kind: "archive-error", reason, wroteAny };
}

function conflictFailure(reason: string): StageCaptureResult {
  return { ok: false, kind: "conflict", reason };
}

async function stageStubResolution(
  outDir: string,
  input: Extract<StageCaptureInput, { readonly kind: "resolve-stub" }>,
): Promise<StageCaptureResult> {
  const rootCheck = await checkArchiveFolderPath(outDir, []);
  if (rootCheck.kind === "error") return archiveFailure(rootCheck.reason);
  if (rootCheck.kind === "missing") {
    return conflictFailure(
      `Portal stub "${input.stubId.value}" was not found because portal-stubs.json does not exist in ${outDir}.`,
    );
  }
  const loadedStubs = await readPortalStubs(
    join(rootCheck.path, "portal-stubs.json"),
  );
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
  const prepared = prepareStubTarget(existing, input.payload, input.recordedAt);
  if (!prepared.ok) return archiveFailure(prepared.reason);
  const { locator, relativeSegments, fileName, title, snapshotPayload } =
    prepared.value;
  const blobPath = join(
    rootCheck.path,
    "blobs",
    "sha256",
    input.payload.fingerprint.value,
  );
  const snapshotPath = join(rootCheck.path, ...relativeSegments, fileName);

  if (existing.state.status === "resolved") {
    if (existing.state.fingerprint !== input.payload.fingerprint.value) {
      return {
        ok: false,
        kind: "conflict",
        reason: `Portal stub "${existing.stubId}" is already resolved with ContentFingerprint ${existing.state.fingerprint}; refusing mismatched payload ${input.payload.fingerprint.value}.`,
      };
    }
    return {
      ok: true,
      value: {
        status: "already-present",
        mode: "resolve-stub",
        locator,
        fingerprint: input.payload.fingerprint,
        contentType: existing.state.contentType ?? input.payload.contentType,
        sizeBytes: existing.state.sizeBytes ?? input.payload.sizeBytes,
        blobPath,
        snapshotPath,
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

  const committed = await commitBlobAndSnapshot({
    outDir,
    payload: input.payload,
    relativeSegments,
    fileName,
    snapshotPayload,
  });
  if (!committed.ok) return committed;

  const resolvedState = {
    status: "resolved" as const,
    fingerprint: input.payload.fingerprint.value,
    locator,
    contentType: input.payload.contentType,
    sizeBytes: input.payload.sizeBytes,
    resolvedAt: input.recordedAt,
  };
  const updatedStubs = loadedStubs.value.map((entry, index) =>
    index === stubIndex ? { ...entry, state: resolvedState } : entry,
  );
  const writtenStubs = await writeArchiveJson({
    outDir,
    relativeSegments: [],
    fileName: "portal-stubs.json",
    payload: { version: 1, stubs: updatedStubs },
    maxBytes: maxArchiveJsonBytes,
  });
  if (!writtenStubs.ok) {
    return {
      ok: false,
      kind: "archive-error",
      reason: writtenStubs.reason,
      wroteAny: true,
    };
  }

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

async function stageStandaloneCapture(
  outDir: string,
  input: Extract<StageCaptureInput, { readonly kind: "standalone" }>,
): Promise<StageCaptureResult> {
  const locator = buildCaptureLocator(input.payload.fingerprint);
  const fileName = `${input.payload.fingerprint.value}.json`;
  const captureDirCheck = await checkArchiveFolderPath(outDir, [
    "snapshots",
    "capture",
  ]);
  if (captureDirCheck.kind === "error") {
    return {
      ok: false,
      kind: "archive-error",
      reason: captureDirCheck.reason,
      wroteAny: false,
    };
  }
  if (captureDirCheck.kind === "ok") {
    const existingPath = join(captureDirCheck.path, fileName);
    const loaded = await readArchiveJson(existingPath, maxArchiveJsonBytes);
    if (loaded.kind === "error") {
      return {
        ok: false,
        kind: "archive-error",
        reason: loaded.reason,
        wroteAny: false,
      };
    }
    if (loaded.kind === "found") {
      const parsed = parseCaptureSnapshot(loaded.value, existingPath);
      if (!parsed.ok) {
        return {
          ok: false,
          kind: "archive-error",
          reason: parsed.reason,
          wroteAny: false,
        };
      }
      if (
        parsed.value.title === input.title &&
        parsed.value.occurred === input.occurred.value
      ) {
        return {
          ok: true,
          value: {
            status: "already-present",
            mode: "standalone",
            locator,
            fingerprint: input.payload.fingerprint,
            contentType: parsed.value.contentType,
            sizeBytes: parsed.value.sizeBytes,
            blobPath: join(
              outDir,
              "blobs",
              "sha256",
              input.payload.fingerprint.value,
            ),
            snapshotPath: existingPath,
            title: parsed.value.title,
            occurred: parsed.value.occurred,
            wroteBlob: false,
            wroteSnapshot: false,
            wroteStubs: false,
          },
        };
      }
      return {
        ok: false,
        kind: "conflict",
        reason: `Captured item for ContentFingerprint ${input.payload.fingerprint.value} already exists with title "${parsed.value.title}" and occurred "${parsed.value.occurred}"; refusing conflicting metadata.`,
      };
    }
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
  const committed = await commitBlobAndSnapshot({
    outDir,
    payload: input.payload,
    relativeSegments: ["snapshots", "capture"],
    fileName,
    snapshotPayload: snapshot,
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
): Promise<StageCaptureResult> {
  if (input.kind === "resolve-stub") {
    return stageStubResolution(outDir, input);
  }
  return stageStandaloneCapture(outDir, input);
}
