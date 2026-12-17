import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ByteLimit, EpochMs, SourceMessageId } from "../src/mail-config.ts";
import { readFolderMailMessage } from "../src/mail-folder-message.ts";
import { buildFolderMailSource } from "../src/mail-folder-source.ts";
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

describe("readFolderMailMessage MIME edge cases", () => {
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
      rawBytes: Buffer.from(rawText, "utf8"),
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
      rawBytes: Buffer.from(rawText, "utf8"),
    });
    expect(parsed).not.toBeNull();
    if (parsed === null) return;
    expect(parsed.message.attachments).toEqual([]);
    expect(parsed.message.bodyText).toBe("Hello -- world -- test");
  });

  test("isolates .eml exceeding maxMimeDepth (40 nested multiparts) into EML_PARSE_FAILED while returning sibling valid message", async () => {
    const root = createTempFolder("compass-30-eml-depth-");
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    let nested = [
      'Content-Type: text/plain; charset="utf-8"',
      "",
      "deep leaf",
    ].join("\r\n");
    for (let depth = 40; depth >= 1; depth -= 1) {
      const boundary = `b_depth_${String(depth)}`;
      nested = [
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        nested,
        `--${boundary}--`,
      ].join("\r\n");
    }
    const deepEml = [
      "From: Compass <compass@compass.email>",
      "To: parent@example.com",
      "Subject: Deeply nested",
      `Date: ${new Date(effectiveSinceMs).toUTCString()}`,
      "Message-ID: <deep@compass.email>",
      "MIME-Version: 1.0",
      nested,
      "",
    ].join("\r\n");
    writeFileSync(join(folder, "01-deep.eml"), deepEml);
    writeFileSync(
      join(folder, "02-valid.eml"),
      makePlainEml("Valid sibling", "<valid@compass.email>", effectiveSinceMs),
    );

    const result = await makeFolderSource(folder).readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages.map((m) => m.subject)).toEqual(["Valid sibling"]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.sourceMessageId.value).toBe("eml:01-deep.eml");
    expect(result.failures[0]?.code, result.failures[0]?.reason).toBe(
      "EML_PARSE_FAILED",
    );
  });

  test("refuses truncated multipart missing closing boundary and delimiterless multipart with EML_PARSE_FAILED", async () => {
    const root = createTempFolder("compass-30-eml-trunc-mp-");
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "01-truncated.eml"),
      [
        "From: Compass <compass@compass.email>",
        "Subject: Truncated multipart",
        `Date: ${new Date(effectiveSinceMs).toUTCString()}`,
        "Message-ID: <trunc@compass.email>",
        'Content-Type: multipart/mixed; boundary="b_trunc"',
        "",
        "--b_trunc",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        "Body without closing delimiter.",
      ].join("\r\n"),
    );
    writeFileSync(
      join(folder, "02-delimiterless.eml"),
      [
        "From: Compass <compass@compass.email>",
        "Subject: Delimiterless multipart",
        `Date: ${new Date(effectiveSinceMs).toUTCString()}`,
        "Message-ID: <nodelim@compass.email>",
        'Content-Type: multipart/mixed; boundary="b_missing"',
        "",
        "Plain text with zero matching delimiters.",
      ].join("\r\n"),
    );

    const result = await makeFolderSource(folder).readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toEqual([]);
    expect(
      result.failures.map((f) => ({
        id: f.sourceMessageId.value,
        code: f.code,
      })),
    ).toEqual([
      { id: "eml:01-truncated.eml", code: "EML_PARSE_FAILED" },
      { id: "eml:02-delimiterless.eml", code: "EML_PARSE_FAILED" },
    ]);
  });

  test("fails closed on missing or invalid Date header with EML_PARSE_FAILED and distinct downloadAttachment parse failure", async () => {
    const root = createTempFolder("compass-30-eml-nodate-");
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "01-nodate.eml"),
      [
        "From: Compass <compass@compass.email>",
        "Subject: Missing date",
        "Message-ID: <nodate@compass.email>",
        "",
        "Body without Date header.",
      ].join("\r\n"),
    );
    writeFileSync(
      join(folder, "02-baddate.eml"),
      [
        "From: Compass <compass@compass.email>",
        "Subject: Invalid date",
        "Date: yesterday",
        "Message-ID: <baddate@compass.email>",
        "",
        "Body with invalid Date header.",
      ].join("\r\n"),
    );

    const source = makeFolderSource(folder);
    const result = await source.readWindow({
      window: {
        effectiveSinceMs: mustParse(EpochMs.parse(0)),
        untilMs: mustParse(EpochMs.parse(Date.now() + 86_400_000)),
      },
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toEqual([]);
    expect(
      result.failures.map((f) => ({
        id: f.sourceMessageId.value,
        code: f.code,
      })),
    ).toEqual([
      { id: "eml:01-nodate.eml", code: "EML_PARSE_FAILED" },
      { id: "eml:02-baddate.eml", code: "EML_PARSE_FAILED" },
    ]);

    const downloaded = await source.downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("eml:01-nodate.eml")),
        key: { kind: "mime", partId: "0" },
        payload: { kind: "remote", attachmentId: "0" },
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 10,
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
      expect(downloaded.reason.toLowerCase()).toContain("parse");
    }
  });

  test("refuses when writeStagedAttachment parent directory cannot be fsynced due to symlink", async () => {
    const root = createTempFolder("compass-30-eml-dirsync-");
    const folder = join(root, "inbox");
    const realOut = join(root, "real-out");
    const linkOut = join(root, "link-out");
    mkdirSync(folder, { recursive: true });
    mkdirSync(realOut, { recursive: true });
    symlinkSync(realOut, linkOut);
    const eml = [
      "From: Compass <compass@compass.email>",
      "To: parent@example.com",
      "Subject: Dir fsync",
      `Date: ${new Date(effectiveSinceMs).toUTCString()}`,
      "Message-ID: <dirsync@compass.email>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b_dirsync"',
      "",
      "--b_dirsync",
      'Content-Type: application/pdf; name="doc.pdf"',
      'Content-Disposition: attachment; filename="doc.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("%PDF-1.4\n%%EOF\n", "utf8").toString("base64"),
      "--b_dirsync--",
      "",
    ].join("\r\n");
    writeFileSync(join(folder, "01.eml"), eml);
    const source = makeFolderSource(folder);
    const win = await source.readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(win.ok).toBe(true);
    if (!win.ok) return;
    const target = win.messages[0]?.attachments[0];
    expect(target).toBeDefined();
    if (target === undefined) return;
    const dl = await source.downloadAttachment({
      target,
      outputPath: join(linkOut, "out.pdf"),
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(dl.ok).toBe(false);
    if (!dl.ok) {
      expect(dl.causeCode).toBe("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE");
      expect(dl.reason).toContain("ELOOP");
    }
  });
});
