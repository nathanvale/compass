import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { buildCli } from "../src/commands.ts";
import type { MailSource } from "../src/mail/attachment.ts";
import { ContentFingerprint } from "../src/mail/rules.ts";
import { buildMailSnapshotId } from "../src/mail/locator/rules.ts";
import {
  defaultMailExportConfig,
  makeHealthyMailMessage,
  makeMailAttachmentTarget,
  mustParseMailValue,
  runMailEnvelope,
  unusedMailPortalProbe,
  writeMailConfigOnly,
} from "./support/mail-export-fixture.ts";
import { boundedWait } from "./support/bounded-wait.ts";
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

describe("compass mail export state validation, partial effects, and archive lock contention", () => {
  test("refuses attachment-free export with corrupt portal-stubs.json before writing any mail snapshot", async () => {
    const root = createTempFolder("compass-32-corrupt-stubs-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(outDir, "portal-stubs.json"), "{MALFORMED JSON", {
      mode: 0o600,
    });

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [makeHealthyMailMessage({ attachments: [] })],
          failures: [],
        }),
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_STATE_UNAVAILABLE");
    expect(res.result.transactionState).toBe("unchanged");
    const mailSnapDir = join(outDir, "snapshots", "mail");
    const snapCount = existsSync(mailSnapDir)
      ? readdirSync(mailSnapDir).length
      : 0;
    expect(snapCount).toBe(0);
    expect(existsSync(batchOut)).toBe(false);
  });

  test("returns DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT with truthful completed=[archive.commit] and remaining=[batch.write] when --batch-out parent is blocked by a regular file on 0-blob export", async () => {
    const root = createTempFolder("compass-32-ro-batch-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const blockingFilePath = join(root, "blocking-parent");
    const batchOut = join(blockingFilePath, "batch.json");

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () => {
        writeFileSync(blockingFilePath, "not-a-directory\n", { mode: 0o600 });
        return Promise.resolve({
          ok: true,
          messages: [makeHealthyMailMessage({ attachments: [] })],
          failures: [],
        });
      },
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT");
    expect(res.result.transactionState).toBe("partially-completed");
    expect(res.result.effects.completed).toEqual(["archive.commit"]);
    expect(res.result.effects.remaining).toEqual(["batch.write"]);
    expect(res.result.effects.uncertain).toEqual([]);
    expect(res.result.repairAction).toContain("--batch-out was not written");
    expect(existsSync(batchOut)).toBe(false);
  });

  test("refuses symlinked snapshots directory on 0-blob export before archive.commit with zero writes", async () => {
    const root = createTempFolder("compass-32-symlink-snaps-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const outsideSnaps = join(root, "outside-snaps");
    const batchOut = join(root, "batch.json");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    mkdirSync(outsideSnaps, { recursive: true, mode: 0o700 });
    symlinkSync(outsideSnaps, join(outDir, "snapshots"));

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [makeHealthyMailMessage({ attachments: [] })],
          failures: [],
        }),
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_STATE_UNAVAILABLE");
    expect(res.result.transactionState).toBe("unchanged");
    expect(readdirSync(outsideSnaps)).toEqual([]);
    expect(existsSync(batchOut)).toBe(false);
  });

  test("preserves unknown transaction proof when storeMailBatch fails during archive.commit with wroteAny false", async () => {
    const root = createTempFolder("compass-32-commit-wroteany-false-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");
    const message = makeHealthyMailMessage({ attachments: [] });
    if (message.mailMessageId === null) {
      throw new Error("Expected healthy mail message to carry mailMessageId.");
    }
    const mailSnapDir = join(outDir, "snapshots", "mail");
    mkdirSync(mailSnapDir, { recursive: true, mode: 0o700 });
    const blockingTarget = join(
      mailSnapDir,
      `${buildMailSnapshotId(message.mailMessageId)}.json`,
    );
    mkdirSync(blockingTarget, { mode: 0o700 });

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [message],
          failures: [],
        }),
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_PARTIAL_DOWNLOAD");
    expect(res.result.transactionState).toBe("unknown");
    expect(res.result.effects.uncertain).toEqual(["archive.commit"]);
    expect(res.result.repairAction).toContain("inspect");
    expect(res.result.repairAction).toContain("--batch-out");
    expect(res.result.repairAction).not.toContain(
      "--batch-out was not written",
    );
    expect(res.result.repairAction).toContain(
      "Claim Check skips downloads only",
    );
    expect(existsSync(batchOut)).toBe(false);
  });

  test("returns DOMAIN_COMPASS_PARTIAL_DOWNLOAD with unknown transactionState and Mail repair text when batch.write fails after commit", async () => {
    const root = createTempFolder("compass-32-unknown-batch-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch-dir-conflict");

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () => {
        mkdirSync(batchOut, { recursive: true, mode: 0o700 });
        return Promise.resolve({
          ok: true,
          messages: [makeHealthyMailMessage({ attachments: [] })],
          failures: [],
        });
      },
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_PARTIAL_DOWNLOAD");
    expect(res.result.transactionState).toBe("unknown");
    expect(res.result.repairAction).toContain(
      "Claim Check skips downloads only",
    );
    expect(res.result.repairAction).toContain(
      "uncommitted CAS blobs deduplicate",
    );
    expect(res.result.repairAction).toContain("--batch-out");
    expect(res.result.repairAction).not.toContain(
      "--batch-out was not written",
    );
  });

  test("mail dead-letter refuses nonexistent --out-dir and returns empty list for existing directory without dead-letter.json", async () => {
    const root = createTempFolder("compass-32-dlq-outdir-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const missingDir = join(root, "does-not-exist");
    const existingDir = join(root, "empty-archive");
    mkdirSync(existingDir, { recursive: true, mode: 0o700 });

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
    });

    const missingRes = await runMailEnvelope(cli, [
      "mail",
      "dead-letter",
      "--out-dir",
      missingDir,
      "--json",
    ]);
    expect(missingRes.exitCode, JSON.stringify(missingRes.result)).toBe(3);
    expect(missingRes.result.causeCode).toBe("DOMAIN_COMPASS_PATH_REFUSED");
    expect(missingRes.result.repairAction).toContain("--out-dir");

    const missingHuman = await runInProcess(
      cli.contract,
      cli.setup,
    )(["mail", "dead-letter", "--out-dir", missingDir]);
    expect(missingHuman.kind).toBe("envelope");
    if (missingHuman.kind === "envelope") {
      expect(missingHuman.exitCode, JSON.stringify(missingHuman.envelope)).toBe(
        3,
      );
      const serialized = JSON.stringify(missingHuman.envelope);
      expect(serialized).toContain(missingDir);
      expect(serialized).toContain("Repair:");
    }

    const existingRes = await runMailEnvelope(cli, [
      "mail",
      "dead-letter",
      "--out-dir",
      existingDir,
      "--json",
    ]);
    expect(existingRes.exitCode, JSON.stringify(existingRes.result)).toBe(0);
    expect(existingRes.result.data).toEqual({
      outDir: existingDir,
      entries: [],
    });
  });

  test("returns DOMAIN_COMPASS_HELD when another operation holds the shared ingestion-archive lock", async () => {
    const root = createTempFolder("compass-32-lock-held-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOutA = join(root, "batch-a.json");
    const batchOutB = join(root, "batch-b.json");
    const payload = Buffer.from("%PDF-1.7\nlock-probe\n");
    const sha = createHash("sha256").update(payload).digest("hex");

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            makeHealthyMailMessage({
              attachments: [
                makeMailAttachmentTarget("gmail-100", "2", payload.byteLength),
              ],
            }),
          ],
          failures: [],
        }),
      downloadAttachment: async ({ outputPath }) => {
        entered.resolve();
        await release.promise;
        writeFileSync(outputPath, payload, { mode: 0o600 });
        return {
          ok: true,
          outputPath,
          bytes: payload.byteLength,
          fingerprint: mustParseMailValue(ContentFingerprint.parse(sha)),
        };
      },
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const firstRun = runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOutA,
      "--json",
    ]);

    try {
      const winner = await boundedWait<
        | { readonly entered: true }
        | { readonly entered: false; readonly result: unknown }
      >(
        [
          entered.promise.then(() => ({ entered: true })),
          firstRun.then((result) => ({ entered: false, result })),
        ],
        {
          limitMilliseconds: 5_000,
          what: "first mail export entering attachment download",
        },
      );
      if (!winner.entered) {
        throw new Error(
          `firstRun exited before entering downloader: ${JSON.stringify(winner.result)}`,
        );
      }

      const secondRes = await runMailEnvelope(cli, [
        "mail",
        "export",
        "--since",
        "2025-12-08T00:00:00Z",
        "--until",
        "2025-12-16T00:00:00Z",
        "--record",
        "school-compass",
        "--out-dir",
        outDir,
        "--batch-out",
        batchOutB,
        "--json",
      ]);
      expect(secondRes.exitCode, JSON.stringify(secondRes.result)).toBe(3);
      expect(secondRes.result.causeCode).toBe("DOMAIN_COMPASS_HELD");
      expect(existsSync(batchOutB)).toBe(false);
    } finally {
      release.resolve();
      const firstRes = await firstRun;
      expect(firstRes.exitCode, JSON.stringify(firstRes.result)).toBe(0);
    }
  });
});
