import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ByteLimit, EpochMs, SourceMessageId } from "../src/mail-config.ts";
import { buildFolderMailSource } from "../src/mail-folder-source.ts";
import { readFolderMailMessage } from "../src/mail-message.ts";
import { buildEmlFixture, pdfBytes } from "./support/mail-fixtures.ts";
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

function mustParse<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: string },
): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

const effectiveSinceMs = 1_765_872_000_000;
const untilMs = 1_765_958_400_000;

function makePlainEml(subject: string, messageId: string, ms: number): string {
  return [
    "From: Compass <compass@compass.email>",
    "To: parent@example.com",
    `Subject: ${subject}`,
    `Date: ${new Date(ms).toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    `Plain body for ${subject}.`,
    "",
  ].join("\r\n");
}

describe("buildFolderMailSource edge cases", () => {
  test("tags originKind eml-folder and labels [], rejects missing folder, and isolates symlink .eml", async () => {
    const root = createTempFolder("compass-30-eml-edge-");
    const missingHealth = await buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: join(root, "does-not-exist"),
        dkimPolicy: "if-present",
      },
    }).checkHealth({ signal: new AbortController().signal });
    expect(missingHealth.ok).toBe(false);
    if (!missingHealth.ok) {
      expect(missingHealth.causeCode).toBe(
        "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      );
    }

    const folder = join(root, "eml-symlink");
    mkdirSync(folder, { recursive: true });
    const outside = join(root, "outside.eml");
    writeFileSync(
      outside,
      makePlainEml("Symlinked", "<sym@compass.email>", effectiveSinceMs),
    );
    symlinkSync(outside, join(folder, "link.eml"));
    writeFileSync(
      join(folder, "real.eml"),
      makePlainEml("Real message", "<real@compass.email>", effectiveSinceMs),
    );

    const result = await buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: folder,
        dkimPolicy: "if-present",
      },
    }).readWindow({
      window: {
        effectiveSinceMs: mustParse(EpochMs.parse(effectiveSinceMs)),
        untilMs: mustParse(EpochMs.parse(untilMs)),
      },
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.originKind).toBe("eml-folder");
    expect(result.messages[0]?.labels).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.sourceMessageId.value).toBe("eml:link.eml");
  });

  test("preserves prefix-sharing multipart/related boundary and strips undisposed CSS part", () => {
    const rawText = [
      "From: Compass <compass@compass.email>",
      "To: parent@example.com",
      "Subject: Nested prefix boundary",
      `Date: ${new Date(effectiveSinceMs).toUTCString()}`,
      "Message-ID: <nested@compass.email>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="part_1"',
      "",
      "--part_1",
      'Content-Type: multipart/related; boundary="part_1_rel"',
      "",
      "--part_1_rel",
      'Content-Type: text/plain; charset="utf-8"',
      "",
      "Body with --part_1 inline text.",
      "--part_1_rel",
      'Content-Type: text/css; name="inline.css"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("p { margin: 0; }", "utf8").toString("base64"),
      "--part_1_rel--",
      "--part_1--",
      "",
    ].join("\r\n");
    const parsed = readFolderMailMessage({
      sourceMessageId: mustParse(SourceMessageId.parse("eml:nested.eml")),
      rawText,
      fallbackMtimeMs: effectiveSinceMs,
    });
    expect(parsed).not.toBeNull();
    if (parsed === null) return;
    expect(parsed.message.bodyText).toBe("Body with --part_1 inline text.");
    expect(parsed.message.attachments).toEqual([]);
  });

  test("does not split body on empty MIME boundary parameter", () => {
    const rawText = [
      "From: Compass <compass@compass.email>",
      "To: parent@example.com",
      "Subject: Empty boundary",
      `Date: ${new Date(effectiveSinceMs).toUTCString()}`,
      "Message-ID: <empty-b@compass.email>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary=""',
      "",
      "Hello -- world -- test",
    ].join("\r\n");
    const parsed = readFolderMailMessage({
      sourceMessageId: mustParse(SourceMessageId.parse("eml:empty.eml")),
      rawText,
      fallbackMtimeMs: effectiveSinceMs,
    });
    expect(parsed).not.toBeNull();
    if (parsed === null) return;
    expect(parsed.message.attachments).toEqual([]);
    expect(parsed.message.bodyText).toBe("Hello -- world -- test");
  });

  test("reads and downloads attachments from .eml filenames containing spaces", async () => {
    const root = createTempFolder("compass-30-eml-spaces-");
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "Term 4 Newsletter.eml"),
      buildEmlFixture({
        messageId: "<term4@compass.email>",
        dateHeader: new Date(effectiveSinceMs).toUTCString(),
        subject: "Term 4 Newsletter",
        from: "Compass <compass@compass.email>",
        boundary: "b_term4",
        includeAttachments: true,
      }),
    );
    const source = buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: folder,
        dkimPolicy: "if-present",
      },
    });
    const windowResult = await source.readWindow({
      window: {
        effectiveSinceMs: mustParse(EpochMs.parse(effectiveSinceMs)),
        untilMs: mustParse(EpochMs.parse(untilMs)),
      },
      signal: new AbortController().signal,
    });
    expect(windowResult.ok).toBe(true);
    if (!windowResult.ok) return;
    expect(windowResult.failures).toEqual([]);
    expect(windowResult.messages).toHaveLength(1);
    const pdfTarget = windowResult.messages[0]?.attachments.find(
      (a) => a.filename === "permission.pdf",
    );
    expect(pdfTarget).toBeDefined();
    if (pdfTarget === undefined) return;
    const outPath = join(root, "term4.pdf");
    const downloaded = await source.downloadAttachment({
      target: pdfTarget,
      outputPath: outPath,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(downloaded.ok).toBe(true);
    if (downloaded.ok) {
      expect(readFileSync(outPath)).toEqual(pdfBytes);
    }
  });

  test("refuses symlinked folderPath root in downloadAttachment with DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE", async () => {
    const root = createTempFolder("compass-30-eml-symroot-");
    const realDir = join(root, "real");
    const linkDir = join(root, "link");
    mkdirSync(realDir, { recursive: true });
    writeFileSync(
      join(realDir, "01.eml"),
      buildEmlFixture({
        messageId: "<symroot@compass.email>",
        dateHeader: new Date(effectiveSinceMs).toUTCString(),
        subject: "Symlink root",
        from: "Compass <compass@compass.email>",
        boundary: "b_symroot",
        includeAttachments: true,
      }),
    );
    symlinkSync(realDir, linkDir);
    const source = buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: linkDir,
        dkimPolicy: "if-present",
      },
    });
    const downloaded = await source.downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("eml:01.eml")),
        key: { kind: "mime", partId: "4" },
        attachmentId: "4",
        filename: "permission.pdf",
        contentType: "application/pdf",
        sizeBytes: pdfBytes.length,
      },
      outputPath: join(root, "out.pdf"),
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(downloaded.ok).toBe(false);
    if (!downloaded.ok) {
      expect(downloaded.causeCode).toBe(
        "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      );
      expect(downloaded.failureKind).toBe("systemic");
      expect(downloaded.reason).toContain("real directory");
    }
  });

  test("refuses pre-existing symlink outputPath in downloadAttachment without modifying target", async () => {
    const root = createTempFolder("compass-30-eml-symout-");
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "01.eml"),
      buildEmlFixture({
        messageId: "<symout@compass.email>",
        dateHeader: new Date(effectiveSinceMs).toUTCString(),
        subject: "Symlink out",
        from: "Compass <compass@compass.email>",
        boundary: "b_symout",
        includeAttachments: true,
      }),
    );
    const victimPath = join(root, "victim.txt");
    writeFileSync(victimPath, "ORIGINAL_SECRET_CONTENT");
    const outLink = join(root, "out.pdf");
    symlinkSync(victimPath, outLink);
    const source = buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: folder,
        dkimPolicy: "if-present",
      },
    });
    const downloaded = await source.downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("eml:01.eml")),
        key: { kind: "mime", partId: "4" },
        attachmentId: "4",
        filename: "permission.pdf",
        contentType: "application/pdf",
        sizeBytes: pdfBytes.length,
      },
      outputPath: outLink,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(downloaded.ok).toBe(false);
    expect(readFileSync(victimPath, "utf8")).toBe("ORIGINAL_SECRET_CONTENT");
    if (!downloaded.ok) {
      expect(downloaded.causeCode).toBe(
        "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      );
      expect(downloaded.failureKind).toBe("systemic");
      expect(downloaded.reason).toContain("ELOOP");
    }
  });
});
