import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildCli } from "../src/commands.ts";
import type { MailSource } from "../src/mail-attachment.ts";
import { ContentFingerprint } from "../src/mail-config.ts";
import {
  defaultMailExportConfig,
  makeHealthyMailMessage,
  makeMailAttachmentTarget,
  mustParseMailValue,
  runMailEnvelope,
  unusedMailPortalProbe,
  writeMailConfigOnly,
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

  test("returns DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT with truthful completed=[archive.commit] and remaining=[batch.write] when --batch-out parent is 0500 on 0-blob export", async () => {
    const root = createTempFolder("compass-32-ro-batch-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const roDir = join(root, "ro-parent");
    mkdirSync(roDir, { recursive: true, mode: 0o700 });
    chmodSync(roDir, 0o500);
    const batchOut = join(roDir, "batch.json");

    try {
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
      expect(res.result.causeCode).toBe("DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT");
      expect(res.result.transactionState).toBe("partially-completed");
      expect(res.result.effects.completed).toEqual(["archive.commit"]);
      expect(res.result.effects.remaining).toEqual(["batch.write"]);
      expect(res.result.effects.uncertain).toEqual([]);
      expect(existsSync(batchOut)).toBe(false);
    } finally {
      chmodSync(roDir, 0o700);
    }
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

    await entered.promise;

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

    release.resolve();
    const firstRes = await firstRun;
    expect(firstRes.exitCode, JSON.stringify(firstRes.result)).toBe(0);
  });
});
