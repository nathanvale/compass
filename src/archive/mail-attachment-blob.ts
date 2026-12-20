import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import {
  checkArchiveText,
  readArchiveBlob,
  readArchiveSnapshotEntry,
} from "./ingestion-archive-blob.ts";
import type {
  ArchiveReadOptions,
  MailAttachmentSnapshot,
  ArchiveReadLimits,
} from "./ingestion-archive-read.ts";
import {
  parseMailAttachmentSnapshot,
  checkArchiveReadLimits,
} from "./ingestion-archive-read.ts";
import {
  checkArchiveFolderPath,
  checkArchivePathState,
} from "./ingestion-archive-store.ts";
import type { ContentFingerprint } from "../mail/rules.ts";
import { parseMailCaptureLocator } from "../mail/locator/rules.ts";
import { readCauseCode } from "../portal/rules.ts";

export type MailAttachmentBlob = {
  readonly locator: string;
  readonly verifiedBlobPath: string;
  readonly fingerprint: string;
  readonly sizeBytes: number;
  readonly name: string;
  readonly contentType: string;
};

type MailAttachmentBlobRefusalKind =
  | "not-mail-attachment"
  | "version-unknown"
  | "not-found"
  | "snapshot-corrupt"
  | "blob-missing"
  | "blob-unsafe"
  | "blob-altered"
  | "unreadable"
  | "unavailable";

type MailAttachmentBlobRefusal = {
  readonly ok: false;
  readonly kind: MailAttachmentBlobRefusalKind;
  readonly reason: string;
  readonly repair: string;
};

export type MailAttachmentBlobRead =
  | { readonly ok: true; readonly value: MailAttachmentBlob }
  | MailAttachmentBlobRefusal;

export type MailAttachmentBlobRequest = ArchiveReadOptions & {
  readonly locator: string;
  readonly archiveRoot: string;
};

const blobRepairs: Readonly<Record<MailAttachmentBlobRefusalKind, string>> = {
  "not-mail-attachment":
    "pass a compass:mail/attachment/v1 Source locator; resolve other locator families through sourceLocatorAdapter.",
  "version-unknown":
    "upgrade Compass to a version that reads this locator version.",
  "not-found":
    "run the mail export that archives this Mail attachment, or pass the archive root that holds it.",
  "snapshot-corrupt":
    "remove the corrupt Archive snapshot and rerun the mail export that wrote it.",
  "blob-missing":
    "rerun the mail export so it stores the attachment blob again.",
  "blob-unsafe":
    "replace the symlink or non-regular entry with the real blob folder or file inside the archive root, then rerun the mail export.",
  "blob-altered":
    "remove the altered blob and rerun the mail export so it stores the original bytes again.",
  unreadable:
    "restore read permission on the path named in the reason, and search permission if it is a folder, then retry.",
  unavailable:
    "pass a readable archive root folder, a non-negative maxArchivedBytes and an unaborted signal, then retry.",
};

function refuse(
  kind: MailAttachmentBlobRefusalKind,
  reason: string,
): MailAttachmentBlobRefusal {
  return { ok: false, kind, reason, repair: blobRepairs[kind] };
}

const permissionCauseCodes = new Set(["EACCES", "EPERM"]);

async function findUnreadableEntry(
  rootDir: string,
  folderSegments: readonly string[],
  entryName: string,
): Promise<MailAttachmentBlobRefusal | null> {
  const folders = [rootDir];
  for (const segment of folderSegments) {
    folders.push(join(folders.at(-1) ?? rootDir, segment));
  }
  const probes = [
    ...folders.map((path) => ({
      path,
      mode: fsConstants.R_OK | fsConstants.X_OK,
    })),
    {
      path: join(folders.at(-1) ?? rootDir, entryName),
      mode: fsConstants.R_OK,
    },
  ];
  for (const probe of probes) {
    try {
      await access(probe.path, probe.mode);
    } catch (error) {
      const causeCode = readCauseCode(error);
      if (!permissionCauseCodes.has(causeCode)) return null;
      return {
        ok: false,
        kind: "unreadable",
        reason: `Compass cannot read ${probe.path} (${causeCode}).`,
        repair: `restore read permission on ${probe.path}, and search permission if it is a folder, then retry.`,
      };
    }
  }
  return null;
}

function hasLoneSurrogateText(text: string): boolean {
  return text.length > 0 && checkArchiveText(text) === null;
}

async function nameBlobRefusal(
  rootDir: string,
  fingerprint: ContentFingerprint,
): Promise<MailAttachmentBlobRefusal | null> {
  const blobFolder = await checkArchiveFolderPath(rootDir, ["blobs", "sha256"]);
  if (blobFolder.kind === "missing") {
    return refuse(
      "blob-missing",
      `The archive root ${rootDir} has no blobs/sha256 folder.`,
    );
  }
  if (blobFolder.kind === "error") {
    return refuse("blob-unsafe", blobFolder.reason);
  }
  const blobPath = join(blobFolder.path, fingerprint.value);
  const blobState = await checkArchivePathState(blobPath);
  switch (blobState.kind) {
    case "file":
      return null;
    case "missing":
      return refuse("blob-missing", `Blob ${blobPath} does not exist.`);
    case "error":
      return refuse("blob-unsafe", blobState.reason);
    default: {
      const unhandled: never = blobState;
      return unhandled;
    }
  }
}

async function verifyBlob(
  locator: string,
  snapshot: MailAttachmentSnapshot,
  limits: ArchiveReadLimits,
): Promise<MailAttachmentBlobRead> {
  if (snapshot.sizeBytes > limits.blobMaxBytes) {
    return refuse(
      "unavailable",
      `Mail attachment is ${String(snapshot.sizeBytes)} bytes, above the ${String(limits.blobMaxBytes)} byte read limit.`,
    );
  }
  const verified = await readArchiveBlob(
    limits.rootDir,
    snapshot.fingerprint,
    snapshot.sizeBytes,
    false,
    limits,
  );
  if (limits.signal?.aborted) {
    return refuse("unavailable", "The read was aborted.");
  }
  if (!verified.ok) {
    const unreadable = await findUnreadableEntry(
      limits.rootDir,
      ["blobs", "sha256"],
      snapshot.fingerprint.value,
    );
    if (unreadable !== null) return unreadable;
    const named = await nameBlobRefusal(limits.rootDir, snapshot.fingerprint);
    if (named !== null) return named;
    return verified.causeCode === undefined
      ? refuse(
          "blob-altered",
          `Blob ${snapshot.fingerprint.value} does not match its recorded size ${String(snapshot.sizeBytes)} and Content fingerprint.`,
        )
      : refuse(
          "unavailable",
          `Could not read blob ${snapshot.fingerprint.value} (${verified.causeCode}).`,
        );
  }
  return {
    ok: true,
    value: {
      locator,
      verifiedBlobPath: verified.blobPath,
      fingerprint: snapshot.fingerprint.value,
      sizeBytes: snapshot.sizeBytes,
      name: snapshot.name,
      contentType: snapshot.contentType,
    },
  };
}

export async function readMailAttachmentBlob(
  request: MailAttachmentBlobRequest,
): Promise<MailAttachmentBlobRead> {
  const limits = checkArchiveReadLimits(request.archiveRoot, {
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    ...(request.maxArchivedBytes === undefined
      ? {}
      : { maxArchivedBytes: request.maxArchivedBytes }),
  });
  if (limits === null) {
    return refuse(
      "unavailable",
      "The archive root, maxArchivedBytes or signal cannot be used for a read.",
    );
  }
  const parsed = parseMailCaptureLocator(request.locator);
  if (parsed.kind === "version-unknown") {
    return refuse("version-unknown", "The locator version is not supported.");
  }
  if (parsed.kind !== "mail-attachment") {
    return refuse(
      "not-mail-attachment",
      "The locator is not a Mail attachment Source locator.",
    );
  }
  const loaded = await readArchiveSnapshotEntry(
    limits.rootDir,
    ["snapshots", "mail-attachment"],
    `${parsed.snapshotId}.json`,
    limits.metadataJsonMaxBytes,
    limits.signal,
  );
  if (loaded.kind === "not-found") {
    return refuse(
      "not-found",
      `No Archive snapshot for this locator under ${limits.rootDir}.`,
    );
  }
  if (loaded.kind === "unavailable") {
    if (limits.signal?.aborted) {
      return refuse("unavailable", "The read was aborted.");
    }
    const unreadable = await findUnreadableEntry(
      limits.rootDir,
      ["snapshots", "mail-attachment"],
      `${parsed.snapshotId}.json`,
    );
    return (
      unreadable ??
      refuse(
        "snapshot-corrupt",
        `The Archive snapshot for this locator under ${limits.rootDir} is malformed, too large or a symlink.`,
      )
    );
  }
  const snapshot = parseMailAttachmentSnapshot(loaded.value, request.locator);
  if (
    snapshot === null ||
    hasLoneSurrogateText(snapshot.name) ||
    hasLoneSurrogateText(snapshot.contentType)
  ) {
    return refuse(
      "snapshot-corrupt",
      `Archive snapshot ${loaded.path} is corrupt or does not match the locator.`,
    );
  }
  return await verifyBlob(request.locator, snapshot, limits);
}
