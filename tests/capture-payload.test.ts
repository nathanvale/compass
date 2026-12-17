import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { maxCaptureBytes } from "../src/capture/rules.ts";
import { readCapturePayload } from "../src/capture/payload.ts";
import { ByteLimit } from "../src/mail/rules.ts";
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

function writeSparsePdf(targetPath: string, totalBytes: number): void {
  const header = Buffer.from("%PDF-1.7\n");
  const fd = openSync(targetPath, "w", 0o600);
  try {
    writeSync(fd, header, 0, header.length, 0);
    ftruncateSync(fd, totalBytes);
  } finally {
    closeSync(fd);
  }
}

describe("readCapturePayload (AC-08)", () => {
  test("accepts magic-byte-verified .pdf, .docx, .png, .jpg, .jpeg, .txt, and .md payloads", async () => {
    const root = createTempFolder("compass-33-valid-");
    const cases: readonly {
      readonly name: string;
      readonly bytes: Buffer;
      readonly expectedType: string;
    }[] = [
      {
        name: "notice.pdf",
        bytes: Buffer.from("%PDF-1.7\nSchool excursion notice\n"),
        expectedType: "application/pdf",
      },
      {
        name: "form.docx",
        bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]),
        expectedType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      {
        name: "flyer.png",
        bytes: Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
        ]),
        expectedType: "image/png",
      },
      {
        name: "photo.jpg",
        bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
        expectedType: "image/jpeg",
      },
      {
        name: "photo.JPEG",
        bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]),
        expectedType: "image/jpeg",
      },
      {
        name: "notes.txt",
        bytes: Buffer.from("Term 4 assembly starts at 09:00.\n", "utf8"),
        expectedType: "text/plain",
      },
      {
        name: "summary.md",
        bytes: Buffer.from("# Term 4 Assembly\n\nBring hats.\n", "utf8"),
        expectedType: "text/markdown",
      },
    ];

    for (const item of cases) {
      const targetPath = join(root, item.name);
      writeFileSync(targetPath, item.bytes);
      const expectedSha = createHash("sha256").update(item.bytes).digest("hex");
      const result = await readCapturePayload({ path: targetPath });
      expect(result.ok, `${item.name}: ${JSON.stringify(result)}`).toBe(true);
      if (!result.ok) continue;
      expect(String(result.value.contentType)).toBe(item.expectedType);
      expect(result.value.sizeBytes).toBe(item.bytes.length);
      expect(result.value.fingerprint.value).toBe(expectedSha);
    }
  });

  test("allows exact 50 MiB PDF and refuses 50 MiB + 1 byte before reading bytes", async () => {
    const root = createTempFolder("compass-33-limit-");
    const exactPath = join(root, "exact-50mib.pdf");
    const overPath = join(root, "over-50mib.pdf");

    writeSparsePdf(exactPath, maxCaptureBytes);
    writeSparsePdf(overPath, maxCaptureBytes + 1);

    const exactResult = await readCapturePayload({ path: exactPath });
    expect(exactResult.ok, JSON.stringify(exactResult)).toBe(true);
    if (exactResult.ok) {
      expect(exactResult.value.sizeBytes).toBe(maxCaptureBytes);
      expect(exactResult.value.contentType).toBe("application/pdf");
    }

    const overResult = await readCapturePayload({ path: overPath });
    expect(overResult.ok).toBe(false);
    if (!overResult.ok) {
      expect(overResult.reason).toContain("exceeds maximum size");
      expect(overResult.reason).toContain(String(maxCaptureBytes));
    }

    const customLimit = ByteLimit.parse(16);
    expect(customLimit.ok).toBe(true);
    if (!customLimit.ok) return;
    const tinyInvalidPdfOverLimit = join(root, "tiny-over.pdf");
    writeFileSync(tinyInvalidPdfOverLimit, Buffer.from("NOT_A_PDF_AT_ALL_17"));
    const preReadRefusal = await readCapturePayload({
      path: tinyInvalidPdfOverLimit,
      maxBytes: customLimit.value,
    });
    expect(preReadRefusal.ok).toBe(false);
    if (!preReadRefusal.ok) {
      expect(preReadRefusal.reason).toContain("exceeds maximum size");
      expect(preReadRefusal.reason).not.toContain("magic bytes");
    }
  });

  test("refuses .har, .html, .htm, .mhtml, .mht, .webarchive, and unknown extensions with Print-to-PDF repair", async () => {
    const root = createTempFolder("compass-33-ext-");
    const refusedNames = [
      "session.har",
      "page.html",
      "page.htm",
      "archive.mhtml",
      "archive.mht",
      "safari.webarchive",
      "bundle.zip",
      "noext",
    ];
    for (const name of refusedNames) {
      const targetPath = join(root, name);
      writeFileSync(targetPath, Buffer.from("%PDF-1.7\n"));
      const result = await readCapturePayload({ path: targetPath });
      expect(result.ok, name).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain("Print-to-PDF");
      }
    }
  });

  test("refuses magic-byte mismatches, empty payloads, directories, and symlinks to valid PDFs", async () => {
    const root = createTempFolder("compass-33-magic-");
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const pdfBytes = Buffer.from("%PDF-1.7\nValid PDF body\n");

    const pdfWithPng = join(root, "disguised.pdf");
    writeFileSync(pdfWithPng, pngBytes);
    const pdfCheck = await readCapturePayload({ path: pdfWithPng });
    expect(pdfCheck.ok).toBe(false);
    if (!pdfCheck.ok) expect(pdfCheck.reason).toContain("magic bytes");

    const pngWithPdf = join(root, "disguised.png");
    writeFileSync(pngWithPdf, pdfBytes);
    const pngCheck = await readCapturePayload({ path: pngWithPdf });
    expect(pngCheck.ok).toBe(false);
    if (!pngCheck.ok) expect(pngCheck.reason).toContain("magic bytes");

    const docxBad = join(root, "bad.docx");
    writeFileSync(docxBad, pdfBytes);
    const docxCheck = await readCapturePayload({ path: docxBad });
    expect(docxCheck.ok).toBe(false);
    if (!docxCheck.ok) expect(docxCheck.reason).toContain("magic bytes");

    const emptyPdf = join(root, "empty.pdf");
    writeFileSync(emptyPdf, Buffer.alloc(0));
    const emptyCheck = await readCapturePayload({ path: emptyPdf });
    expect(emptyCheck.ok).toBe(false);
    if (!emptyCheck.ok) expect(emptyCheck.reason).toContain("empty");

    const realPdf = join(root, "real.pdf");
    writeFileSync(realPdf, pdfBytes);
    const linkedPdf = join(root, "linked.pdf");
    symlinkSync(realPdf, linkedPdf);
    const symlinkCheck = await readCapturePayload({ path: linkedPdf });
    expect(symlinkCheck.ok).toBe(false);
    if (!symlinkCheck.ok) expect(symlinkCheck.reason).toContain("symlink");

    const dirAsPdf = join(root, "folder.pdf");
    mkdirSync(dirAsPdf);
    const dirCheck = await readCapturePayload({ path: dirAsPdf });
    expect(dirCheck.ok).toBe(false);
  });

  test("refuses HAR JSON, HTML, MHTML, raw cookie/query secrets, NUL bytes, and cross-chunk disguises in .txt and .md", async () => {
    const root = createTempFolder("compass-33-text-");
    const disguisedCases: readonly {
      readonly name: string;
      readonly content: Buffer;
    }[] = [
      {
        name: "har-entries.txt",
        content: Buffer.from('{"log": {"version": "1.2", "entries": []}}'),
      },
      {
        name: "har-cookies.md",
        content: Buffer.from('{"log": {"cookies": [{"name": "sid"}]}}'),
      },
      {
        name: "html-tag.txt",
        content: Buffer.from("<html><body>Portal</body></html>"),
      },
      {
        name: "doctype.md",
        content: Buffer.from("<!DOCTYPE html>\n<p>Saved</p>"),
      },
      {
        name: "mhtml.txt",
        content: Buffer.from(
          "MIME-Version: 1.0\r\nContent-Location: https://example.invalid/\r\n",
        ),
      },
      {
        name: "cookie-header.txt",
        content: Buffer.from("Cookie: session=abc123\n"),
      },
      {
        name: "aspnet-cookie.md",
        content: Buffer.from("ASP.NET_SessionId=synthetic_value\n"),
      },
      {
        name: "cf-clearance.txt",
        content: Buffer.from("cf_clearance=synthetic_cf\n"),
      },
      {
        name: "access-token.txt",
        content: Buffer.from(
          "https://example-vic.compass.education/?accessToken=SECRET_123\n",
        ),
      },
      {
        name: "boundary-cookie.txt",
        content: Buffer.from(`${"a".repeat(65_532)}\nCookie: split-boundary\n`),
      },
      {
        name: "boundary-har.txt",
        content: Buffer.from(`{"log": ${" ".repeat(70_000)}"entries": []}`),
      },
      {
        name: "nul-byte.txt",
        content: Buffer.from([0x68, 0x69, 0x00, 0x21]),
      },
      {
        name: "bad-utf8.txt",
        content: Buffer.from([0x68, 0x69, 0xff, 0xfe]),
      },
    ];

    for (const item of disguisedCases) {
      const targetPath = join(root, item.name);
      writeFileSync(targetPath, item.content);
      const result = await readCapturePayload({ path: targetPath });
      expect(result.ok, item.name).toBe(false);
    }

    const controller = new AbortController();
    controller.abort();
    const okTxt = join(root, "ok.txt");
    writeFileSync(okTxt, "Safe plain text note.\n");
    const aborted = await readCapturePayload({
      path: okTxt,
      signal: controller.signal,
    });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.reason).toContain("cancelled");

    const fifoPath = join(root, "pipe.pdf");
    const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    expect(mkfifo.status).toBe(0);
    const fifoResult = await readCapturePayload({ path: fifoPath });
    expect(fifoResult.ok).toBe(false);
    if (!fifoResult.ok) expect(fifoResult.reason).toContain("regular document");

    const multiChunkPath = join(root, "large.txt");
    writeFileSync(multiChunkPath, "safe line\n".repeat(40_000));
    const midController = new AbortController();
    let readsObserved = 0;
    const midSignal = new Proxy(midController.signal, {
      get(target, prop) {
        if (prop === "aborted") {
          readsObserved += 1;
          if (readsObserved >= 3) {
            midController.abort();
            return true;
          }
          return false;
        }
        const value: unknown = Reflect.get(target, prop);
        return value;
      },
    });
    const midAborted = await readCapturePayload({
      path: multiChunkPath,
      signal: midSignal,
    });
    expect(midAborted.ok).toBe(false);
    expect(readsObserved).toBeGreaterThanOrEqual(3);
    if (!midAborted.ok) expect(midAborted.reason).toContain("cancelled");
  });

  test("includes cause-specific Repair guidance for NUL-byte and invalid UTF-8 refusals", async () => {
    const root = createTempFolder("compass-33-utf8-repair-");
    const nulPath = join(root, "nul.txt");
    writeFileSync(nulPath, Buffer.from([0x68, 0x69, 0x00, 0x21]));
    const nulResult = await readCapturePayload({ path: nulPath });
    expect(nulResult.ok).toBe(false);
    if (!nulResult.ok) {
      expect(nulResult.reason).toContain("Repair:");
      expect(nulResult.reason).toContain("UTF-8");
      expect(nulResult.reason).toContain("NUL");
    }

    const badUtf8Path = join(root, "bad-utf8.txt");
    writeFileSync(badUtf8Path, Buffer.from([0x68, 0x69, 0xff, 0xfe]));
    const badUtf8Result = await readCapturePayload({ path: badUtf8Path });
    expect(badUtf8Result.ok).toBe(false);
    if (!badUtf8Result.ok) {
      expect(badUtf8Result.reason).toContain("Repair:");
      expect(badUtf8Result.reason).toContain("UTF-8");
    }

    const truncatedUtf8Path = join(root, "truncated-utf8.txt");
    writeFileSync(truncatedUtf8Path, Buffer.from([0x68, 0x69, 0xe2, 0x82]));
    const truncatedResult = await readCapturePayload({
      path: truncatedUtf8Path,
    });
    expect(truncatedResult.ok).toBe(false);
    if (!truncatedResult.ok) {
      expect(truncatedResult.reason).toContain("Repair:");
      expect(truncatedResult.reason).toContain("UTF-8");
    }
  });

  test("preserves word-boundary context across 64 KiB overlap so myCookie: is allowed while split Cookie: is refused", async () => {
    const root = createTempFolder("compass-33-overlap-word-");
    const benignPath = join(root, "benign-boundary.txt");
    writeFileSync(
      benignPath,
      `${"a".repeat(65_278)}myCookie: recipe\n${"b".repeat(1024)}`,
      "utf8",
    );
    const benignResult = await readCapturePayload({ path: benignPath });
    expect(benignResult.ok, JSON.stringify(benignResult)).toBe(true);

    const secretPath = join(root, "secret-boundary.txt");
    writeFileSync(
      secretPath,
      `${"a".repeat(65_279)}\nCookie: session=abc\n${"b".repeat(1024)}`,
      "utf8",
    );
    const secretResult = await readCapturePayload({ path: secretPath });
    expect(secretResult.ok).toBe(false);
  });

  test("refuses when aborted during the final read, when truncated during read, or when path has leading spaces", async () => {
    const root = createTempFolder("compass-33-stream-edge-");
    const smallPath = join(root, "small.txt");
    writeFileSync(smallPath, "Short safe note.\n", "utf8");

    const finalAbortController = new AbortController();
    let finalChecks = 0;
    const finalAbortSignal = new Proxy(finalAbortController.signal, {
      get(target, prop) {
        if (prop === "aborted") {
          finalChecks += 1;
          if (finalChecks >= 5) {
            finalAbortController.abort();
            return true;
          }
          return false;
        }
        const value: unknown = Reflect.get(target, prop);
        return value;
      },
    });
    const finalAborted = await readCapturePayload({
      path: smallPath,
      signal: finalAbortSignal,
    });
    expect(finalAborted.ok).toBe(false);
    if (!finalAborted.ok) expect(finalAborted.reason).toContain("cancelled");

    const shrinkingPath = join(root, "shrinking.txt");
    writeFileSync(shrinkingPath, "safe line\n".repeat(20_000), "utf8");
    const shrinkController = new AbortController();
    let shrinkChecks = 0;
    const shrinkSignal = new Proxy(shrinkController.signal, {
      get(target, prop) {
        if (prop === "aborted") {
          shrinkChecks += 1;
          if (shrinkChecks === 3) {
            truncateSync(shrinkingPath, 65_536);
          }
          return false;
        }
        const value: unknown = Reflect.get(target, prop);
        return value;
      },
    });
    const truncatedRead = await readCapturePayload({
      path: shrinkingPath,
      signal: shrinkSignal,
    });
    expect(truncatedRead.ok).toBe(false);
    if (!truncatedRead.ok) {
      expect(truncatedRead.reason).toContain("truncated during read");
      expect(truncatedRead.reason).toContain(
        "Repair: wait for the browser download to finish and retry.",
      );
    }

    const pdfPath = join(root, "notice.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.7\nValid\n"));
    const paddedPathResult = await readCapturePayload({
      path: ` ${pdfPath}`,
    });
    expect(paddedPathResult.ok).toBe(false);
  });
});
