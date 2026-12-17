import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ByteLimit, EpochMs, SourceMessageId } from "../src/mail-config.ts";
import { buildFolderMailSource } from "../src/mail-folder-source.ts";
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
const defaultWindow = {
  effectiveSinceMs: mustParse(EpochMs.parse(effectiveSinceMs)),
  untilMs: mustParse(EpochMs.parse(untilMs)),
};
const makeFolderSource = (folderPath: string) =>
  buildFolderMailSource({
    provider: { kind: "eml-folder", folderPath, dkimPolicy: "if-present" },
  });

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
        payload: { kind: "remote", attachmentId: "4" },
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
        payload: { kind: "remote", attachmentId: "4" },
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

  test("preserves 8bit binary attachment bytes and decodes iso-8859-1 text part cleanly", async () => {
    const root = createTempFolder("compass-30-eml-8bit-");
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    const rawBinaryPdf = Buffer.from([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3,
      0xcf, 0xd3, 0x0a, 0x80, 0x81, 0x99, 0xfe, 0xff, 0x0a, 0x25, 0x25, 0x45,
      0x4f, 0x46, 0x0a,
    ]);
    const expectedSha = new Bun.CryptoHasher("sha256")
      .update(rawBinaryPdf)
      .digest("hex");
    const latin1Body = Buffer.from("Caf\xe9 notice \xa310", "latin1");
    const emlBytes = Buffer.concat([
      Buffer.from(
        [
          "From: Compass <compass@compass.email>",
          "To: parent@example.com",
          "Subject: Binary 8bit test",
          `Date: ${new Date(effectiveSinceMs).toUTCString()}`,
          "Message-ID: <8bit@compass.email>",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="b_8bit"',
          "",
          "--b_8bit",
          'Content-Type: text/plain; charset="iso-8859-1"',
          "Content-Transfer-Encoding: 8bit",
          "",
        ].join("\r\n") + "\r\n",
        "latin1",
      ),
      latin1Body,
      Buffer.from(
        [
          "",
          "--b_8bit",
          'Content-Type: application/pdf; name="binary.pdf"',
          'Content-Disposition: attachment; filename="binary.pdf"',
          "Content-Transfer-Encoding: 8bit",
          "",
        ].join("\r\n") + "\r\n",
        "latin1",
      ),
      rawBinaryPdf,
      Buffer.from("\r\n--b_8bit--\r\n", "latin1"),
    ]);
    writeFileSync(join(folder, "01-binary.eml"), emlBytes);

    const source = makeFolderSource(folder);
    const windowRes = await source.readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(windowRes.ok).toBe(true);
    if (!windowRes.ok) return;
    expect(windowRes.messages).toHaveLength(1);
    const message = windowRes.messages[0];
    expect(message?.bodyText).toBe("Caf\u00e9 notice \u00a310");
    const pdfTarget = message?.attachments[0];
    expect(pdfTarget).toBeDefined();
    if (pdfTarget === undefined) return;
    expect(pdfTarget.sizeBytes).toBe(rawBinaryPdf.byteLength);

    const outPath = join(root, "binary.pdf");
    const downloaded = await source.downloadAttachment({
      target: pdfTarget,
      outputPath: outPath,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(downloaded.ok).toBe(true);
    if (downloaded.ok) {
      expect(downloaded.bytes).toBe(rawBinaryPdf.byteLength);
      expect(downloaded.fingerprint.value).toBe(expectedSha);
      expect(readFileSync(outPath)).toEqual(rawBinaryPdf);
    }
  });

  test("preserves pre-existing outputPath on refused folder download and writes atomically with 0o600 and zero leftover temp files on success", async () => {
    const root = createTempFolder("compass-30-eml-atomic-");
    const folder = join(root, "inbox");
    const outDir = join(root, "out");
    mkdirSync(folder, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(folder, "01.eml"),
      buildEmlFixture({
        messageId: "<atomic@compass.email>",
        dateHeader: new Date(effectiveSinceMs).toUTCString(),
        subject: "Atomic write test",
        from: "Compass <compass@compass.email>",
        boundary: "b_atomic",
        includeAttachments: true,
      }),
    );

    const source = makeFolderSource(folder);
    const windowRes = await source.readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(windowRes.ok).toBe(true);
    if (!windowRes.ok) return;
    const pdfTarget = windowRes.messages[0]?.attachments.find(
      (a) => a.filename === "permission.pdf",
    );
    expect(pdfTarget).toBeDefined();
    if (pdfTarget === undefined) return;

    const existingPath = join(outDir, "existing.pdf");
    writeFileSync(existingPath, "KEEP_ME_INTACT");

    const maxBytesFail = await source.downloadAttachment({
      target: { ...pdfTarget, sizeBytes: 1 },
      outputPath: existingPath,
      maxBytes: mustParse(ByteLimit.parse(4)),
      signal: new AbortController().signal,
    });
    expect(maxBytesFail.ok).toBe(false);
    expect(readFileSync(existingPath, "utf8")).toBe("KEEP_ME_INTACT");

    const missingPartFail = await source.downloadAttachment({
      target: {
        ...pdfTarget,
        payload: { kind: "remote", attachmentId: "999" },
      },
      outputPath: existingPath,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(missingPartFail.ok).toBe(false);
    expect(readFileSync(existingPath, "utf8")).toBe("KEEP_ME_INTACT");

    const abortedController = new AbortController();
    abortedController.abort();
    const abortedFail = await source.downloadAttachment({
      target: pdfTarget,
      outputPath: existingPath,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: abortedController.signal,
    });
    expect(abortedFail.ok).toBe(false);
    expect(readFileSync(existingPath, "utf8")).toBe("KEEP_ME_INTACT");

    const success = await source.downloadAttachment({
      target: pdfTarget,
      outputPath: existingPath,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(success.ok).toBe(true);
    expect(readFileSync(existingPath)).toEqual(pdfBytes);
    expect(statSync(existingPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(outDir)).toEqual(["existing.pdf"]);
  });

  test("decodes RFC 2047 B and Q encoded EML subjects while preserving raw Subject header", async () => {
    const root = createTempFolder("compass-30-eml-rfc2047-");
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    const rawB = "=?UTF-8?B?VGVybSAyIOKAlCBOb3RpY2U=?=";
    const rawQ = "=?UTF-8?Q?Swimming_=E2=80=93_Friday?=";
    const rawAdj = "=?UTF-8?B?VGVybSAy?=   =?UTF-8?Q?_-_Excursion?=";
    writeFileSync(
      join(folder, "01-b.eml"),
      makePlainEml(rawB, "<b@compass.email>", effectiveSinceMs),
    );
    writeFileSync(
      join(folder, "02-q.eml"),
      makePlainEml(rawQ, "<q@compass.email>", effectiveSinceMs),
    );
    writeFileSync(
      join(folder, "03-adj.eml"),
      makePlainEml(rawAdj, "<adj@compass.email>", effectiveSinceMs),
    );

    const result = await makeFolderSource(folder).readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toHaveLength(3);
    expect(result.messages.map((m) => m.subject)).toEqual([
      "Term 2 \u2014 Notice",
      "Swimming \u2013 Friday",
      "Term 2 - Excursion",
    ]);
    expect(
      result.messages.map(
        (m) => m.headers.find((h) => h.name === "Subject")?.value,
      ),
    ).toEqual([rawB, rawQ, rawAdj]);
  });
});
