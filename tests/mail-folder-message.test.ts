import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ByteLimit, EpochMs, SourceMessageId } from "../src/mail-config.ts";
import {
  readFolderMailMessage,
  readMailSubject,
} from "../src/mail-folder-message.ts";
import { buildFolderMailSource } from "../src/mail-folder-source.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function createInbox(prefix: string): {
  readonly root: string;
  readonly folder: string;
} {
  const root = testFolder(prefix);
  tempFolders.push(root);
  const folder = join(root, "inbox");
  mkdirSync(folder, { recursive: true });
  return { root, folder };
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

const makeSignal = () => new AbortController().signal;
const readFolderWindow = (folder: string, window = defaultWindow) =>
  makeFolderSource(folder).readWindow({ window, signal: makeSignal() });
const defaultDate = new Date(effectiveSinceMs).toUTCString();
const parseEml = (id: string, raw: string | Buffer) =>
  readFolderMailMessage({
    sourceMessageId: mustParse(SourceMessageId.parse(id)),
    rawBytes: typeof raw === "string" ? Buffer.from(raw, "utf8") : raw,
  });

function makeEml(
  subject: string,
  messageId: string,
  extraHeaders: readonly string[],
  bodyLines: readonly string[],
): string {
  return [
    "From: Compass <compass@compass.email>",
    "To: parent@example.com",
    `Subject: ${subject}`,
    `Date: ${defaultDate}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    ...extraHeaders,
    "",
    ...bodyLines,
  ].join("\r\n");
}

describe("readFolderMailMessage MIME edge cases", () => {
  test("preserves prefix-sharing multipart/related boundary and strips undisposed CSS part", () => {
    const rawText = makeEml(
      "Nested prefix boundary",
      "<nested@compass.email>",
      ['Content-Type: multipart/mixed; boundary="part_1"'],
      [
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
      ],
    );
    const parsed = parseEml("eml:nested.eml", rawText);
    expect(parsed).not.toBeNull();
    if (parsed === null) return;
    expect(parsed.message.bodyText).toBe("Body with --part_1 inline text.");
    expect(parsed.message.attachments).toEqual([]);
  });

  test("refuses multipart message with empty or missing MIME boundary parameter", () => {
    const emptyBoundary = makeEml(
      "Empty boundary",
      "<empty-b@compass.email>",
      ['Content-Type: multipart/mixed; boundary=""'],
      ["Hello -- world -- test"],
    );
    expect(parseEml("eml:empty.eml", emptyBoundary)).toBeNull();

    const missingBoundary = makeEml(
      "Missing boundary",
      "<missing-b@compass.email>",
      ["Content-Type: multipart/mixed"],
      ["Hello without boundary"],
    );
    expect(parseEml("eml:missing.eml", missingBoundary)).toBeNull();
  });

  test("tokenizes MIME parameters with quoted semicolons and backslash escapes", () => {
    const rawText = makeEml(
      "Quoted param boundary",
      "<quoted-param@compass.email>",
      [
        'Content-Type: multipart/mixed; example="x; boundary=fake"; boundary=real',
      ],
      [
        "--real",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        "Real part body.",
        "--real--",
      ],
    );
    expect(parseEml("eml:quoted-param.eml", rawText)?.message.bodyText).toBe(
      "Real part body.",
    );

    const escapedQuote = makeEml(
      "Escaped quote param",
      "<escaped-param@compass.email>",
      [
        'Content-Type: multipart/mixed; example="a\\"; boundary=fake"; boundary="real_b"',
      ],
      [
        "--real_b",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        "Escaped quote body.",
        "--real_b--",
      ],
    );
    expect(parseEml("eml:escaped.eml", escapedQuote)?.message.bodyText).toBe(
      "Escaped quote body.",
    );
  });

  test("isolates .eml exceeding maxMimeDepth (40 nested multiparts) into EML_PARSE_FAILED while returning sibling valid message", async () => {
    const { folder } = createInbox("compass-30-eml-depth-");
    let nested = 'Content-Type: text/plain; charset="utf-8"\r\n\r\ndeep leaf';
    for (let depth = 40; depth >= 1; depth -= 1) {
      const boundary = `b_depth_${String(depth)}`;
      nested = `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${nested}\r\n--${boundary}--`;
    }
    const deepEml = [
      "From: Compass <compass@compass.email>",
      "To: parent@example.com",
      "Subject: Deeply nested",
      `Date: ${defaultDate}`,
      "Message-ID: <deep@compass.email>",
      "MIME-Version: 1.0",
      nested,
      "",
    ].join("\r\n");
    writeFileSync(join(folder, "01-deep.eml"), deepEml);
    writeFileSync(
      join(folder, "02-valid.eml"),
      makeEml(
        "Valid sibling",
        "<valid@compass.email>",
        ['Content-Type: text/plain; charset="utf-8"'],
        ["Plain body for Valid sibling.", ""],
      ),
    );

    const result = await readFolderWindow(folder);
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
    const { folder } = createInbox("compass-30-eml-trunc-mp-");
    writeFileSync(
      join(folder, "01-truncated.eml"),
      makeEml(
        "Truncated multipart",
        "<trunc@compass.email>",
        ['Content-Type: multipart/mixed; boundary="b_trunc"'],
        [
          "--b_trunc",
          'Content-Type: text/plain; charset="utf-8"',
          "",
          "Body without closing delimiter.",
        ],
      ),
    );
    writeFileSync(
      join(folder, "02-delimiterless.eml"),
      makeEml(
        "Delimiterless multipart",
        "<nodelim@compass.email>",
        ['Content-Type: multipart/mixed; boundary="b_missing"'],
        ["Plain text with zero matching delimiters."],
      ),
    );

    const result = await readFolderWindow(folder);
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
    const { root, folder } = createInbox("compass-30-eml-nodate-");
    writeFileSync(
      join(folder, "01-nodate.eml"),
      "From: Compass <compass@compass.email>\r\nSubject: Missing date\r\nMessage-ID: <nodate@compass.email>\r\n\r\nBody without Date header.",
    );
    writeFileSync(
      join(folder, "02-baddate.eml"),
      "From: Compass <compass@compass.email>\r\nSubject: Invalid date\r\nDate: yesterday\r\nMessage-ID: <baddate@compass.email>\r\n\r\nBody with invalid Date header.",
    );

    const source = makeFolderSource(folder);
    const result = await source.readWindow({
      window: {
        effectiveSinceMs: mustParse(EpochMs.parse(0)),
        untilMs: mustParse(EpochMs.parse(Date.now() + 86_400_000)),
      },
      signal: makeSignal(),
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
      signal: makeSignal(),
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
    const { root, folder } = createInbox("compass-30-eml-dirsync-");
    const realOut = join(root, "real-out");
    const linkOut = join(root, "link-out");
    mkdirSync(realOut, { recursive: true });
    const existingOut = join(realOut, "out.pdf");
    writeFileSync(existingOut, "ORIGINAL_UNTOUCHED");
    symlinkSync(realOut, linkOut);
    writeFileSync(
      join(folder, "01.eml"),
      makeEml(
        "Dir fsync",
        "<dirsync@compass.email>",
        ['Content-Type: multipart/mixed; boundary="b_dirsync"'],
        [
          "--b_dirsync",
          'Content-Type: application/pdf; name="doc.pdf"',
          'Content-Disposition: attachment; filename="doc.pdf"',
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from("%PDF-1.4\n%%EOF\n", "utf8").toString("base64"),
          "--b_dirsync--",
          "",
        ],
      ),
    );
    const source = makeFolderSource(folder);
    const win = await source.readWindow({
      window: defaultWindow,
      signal: makeSignal(),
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
      signal: makeSignal(),
    });
    expect(dl.ok).toBe(false);
    if (!dl.ok) {
      expect(dl.causeCode).toBe("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE");
      expect(dl.reason).toContain("ELOOP");
    }
    expect(readFileSync(existingOut, "utf8")).toBe("ORIGINAL_UNTOUCHED");
    expect(readdirSync(realOut)).toEqual(["out.pdf"]);
  });

  test("fails closed on corrupt base64 in .eml and corrupt or empty inline base64url in folder downloader", async () => {
    const { root, folder } = createInbox("compass-30-eml-bad-b64-");
    const badEml = makeEml(
      "Bad base64",
      "<badb64@compass.email>",
      [
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
      ],
      ["not!valid@base64$$$"],
    );
    expect(parseEml("eml:bad.eml", badEml)).toBeNull();

    writeFileSync(join(folder, "01-bad.eml"), badEml);
    const source = makeFolderSource(folder);
    const win = await source.readWindow({
      window: defaultWindow,
      signal: makeSignal(),
    });
    expect(win.ok).toBe(true);
    if (win.ok) {
      expect(win.messages).toEqual([]);
      expect(win.failures[0]?.code, win.failures[0]?.reason).toBe(
        "EML_PARSE_FAILED",
      );
    }

    const dlInline = (
      encodedData: string,
      sizeBytes: number,
      maxBytesValue: number,
      outName: string,
    ) =>
      source.downloadAttachment({
        target: {
          sourceMessageId: mustParse(SourceMessageId.parse("eml:01-bad.eml")),
          key: { kind: "mime", partId: "0" },
          payload: { kind: "inline", encodedData },
          filename: outName,
          contentType: "application/octet-stream",
          sizeBytes,
        },
        outputPath: join(root, outName),
        maxBytes: mustParse(ByteLimit.parse(maxBytesValue)),
        signal: new AbortController().signal,
      });

    for (const encodedData of ["", "!!!not-base64url!!!", "A"]) {
      const res = await dlInline(encodedData, 4, 1024, "bad-inline.pdf");
      expect(res.ok, encodedData || "empty").toBe(false);
    }

    const oversizedInline = Buffer.alloc(64, 0x41).toString("base64url");
    expect((await dlInline(oversizedInline, 1, 16, "under.bin")).ok).toBe(
      false,
    );

    const smallInline = Buffer.from("hello", "utf8").toString("base64url");
    const overRes = await dlInline(smallInline, 99_999, 16, "over.bin");
    expect(overRes.ok).toBe(true);
    if (overRes.ok) expect(overRes.bytes).toBe(5);
  });

  test("preserves trailing 0x0D in LF-delimited multipart and supports headerless RFC 2046 parts", () => {
    const rawBytes = Buffer.concat([
      Buffer.from(
        `From: Compass <compass@compass.email>\nSubject: LF binary\nDate: ${defaultDate}\nMessage-ID: <lfbin@compass.email>\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary="b_lf"\n\n--b_lf\nContent-Type: application/pdf; name="doc.pdf"\nContent-Disposition: attachment; filename="doc.pdf"\nContent-Transfer-Encoding: binary\n\n`,
        "latin1",
      ),
      Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0d]),
      Buffer.from(
        "\n--b_lf\n\nHeaderless body with \r--b_lf-- inside line.\n--b_lf--\n",
        "latin1",
      ),
    ]);
    const parsed = parseEml("eml:lf.eml", rawBytes);
    expect(parsed?.partsById.get("0")?.decodedBytes).toEqual(
      Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0d]),
    );
    expect(parsed?.message.bodyText).toBe(
      "Headerless body with \r--b_lf-- inside line.",
    );
  });

  test("enforces RFC 2047 strict B-word base64, Q-word ASCII, selective whitespace collapse, and split UTF-8", () => {
    expect(readMailSubject("=?UTF-8?B?abcde?=")).toBe("=?UTF-8?B?abcde?=");
    expect(readMailSubject("=?UTF-8?Q?caf\u00e9?=")).toBe(
      "=?UTF-8?Q?caf\u00e9?=",
    );
    expect(readMailSubject("=?UTF-8?Q?bad=ZZ?=")).toBe("=?UTF-8?Q?bad=ZZ?=");
    expect(readMailSubject("=?UTF-8?Q?trail=?=")).toBe("=?UTF-8?Q?trail=?=");
    expect(
      readMailSubject("=?UTF-8?B?SGVsbG8=?=   =?UNKNOWN?B?V29ybGQ=?="),
    ).toBe("Hello   =?UNKNOWN?B?V29ybGQ=?=");
    expect(readMailSubject("=?UTF-8?B?8J8=?= =?UTF-8?B?mIA=?=")).toBe(
      "\u{1F600}",
    );
  });

  test("rejects unknown Content-Transfer-Encoding and malformed quoted-printable escapes", () => {
    const qpHeaders = [
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
    ];
    expect(
      parseEml(
        "eml:uu.eml",
        makeEml(
          "Unknown transfer encoding",
          "<uuencode@compass.email>",
          [
            "Content-Type: text/plain; charset=utf-8",
            "Content-Transfer-Encoding: x-uuencode",
          ],
          ["begin 644 note.txt"],
        ),
      ),
    ).toBeNull();
    for (const badBody of ["bad=ZZescape", "trailing=", "short=1"]) {
      const badQp = makeEml("Bad QP", "<badqp@compass.email>", qpHeaders, [
        badBody,
      ]);
      expect(parseEml("eml:badqp.eml", badQp), badBody).toBeNull();
    }
    const validQp = makeEml("Valid QP", "<validqp@compass.email>", qpHeaders, [
      "Caf=C3=A9=",
      " =3D ok",
    ]);
    expect(parseEml("eml:validqp.eml", validQp)?.message.bodyText).toBe(
      "Caf\u00e9 = ok",
    );
  });
});
