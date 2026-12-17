import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import { contractFor } from "agent-cli-kernel";
import { commands } from "../src/commands.ts";
import {
  ByteLimit,
  EpochMs,
  MailAddress,
  SourceMessageId,
} from "../src/mail-config.ts";
import { readProgramMailMessage } from "../src/mail-message.ts";
import { buildProgramMailSource } from "../src/mail-program-source.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function mustParse<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: string },
): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

const boundaryContract = contractFor({ cli: "compass", commands });
const windowStart = mustParse(EpochMs.parse(1_765_872_000_000));
const unusedPrograms: ProgramsCapability = {
  inspect: () => Promise.reject(new Error("unexpected inspect call")),
  supplied: () => Promise.reject(new Error("unexpected supplied call")),
  domain: (recorded) => ({
    effect: recorded.effect,
    start: () => Promise.reject(new Error("unexpected domain call")),
  }),
};

describe("mail message inline attachment validation and charset decoding", () => {
  test("validates inline base64url, derives actual sizeBytes, assigns unique inline keys, and decodes declared charset", async () => {
    const root = testFolder("compass-30-gog-inline-");
    tempFolders.push(root);
    const msgId = mustParse(SourceMessageId.parse("msg_inline"));
    const makeMsgJson = (payload: Record<string, unknown>) =>
      JSON.stringify({
        message: {
          id: "msg_inline",
          internalDate: String(windowStart.value + 1_000),
          labelIds: ["INBOX"],
          payload,
        },
      });

    const badInlineParsed = readProgramMailMessage(
      msgId,
      makeMsgJson({
        mimeType: "multipart/mixed",
        headers: [],
        parts: [
          {
            partId: "1",
            mimeType: "application/pdf",
            filename: "bad.pdf",
            headers: [
              {
                name: "Content-Disposition",
                value: 'attachment; filename="bad.pdf"',
              },
            ],
            body: { data: "not!valid!base64url", size: 10 },
          },
        ],
      }),
    );
    expect(badInlineParsed.ok).toBe(false);

    const inlineBytes = Buffer.from("REAL_INLINE_BYTES", "utf8");
    const latin1Body = Buffer.from("Caf\u00e9 notice", "latin1").toString(
      "base64url",
    );
    const validParsed = readProgramMailMessage(
      msgId,
      makeMsgJson({
        mimeType: "multipart/mixed",
        headers: [],
        parts: [
          {
            partId: "0",
            mimeType: "text/plain",
            headers: [
              {
                name: "Content-Type",
                value: 'text/plain; charset="iso-8859-1"',
              },
            ],
            body: { data: latin1Body, size: 11 },
          },
          {
            partId: "",
            mimeType: "application/pdf",
            filename: "",
            headers: [{ name: "Content-Disposition", value: "attachment" }],
            body: { data: inlineBytes.toString("base64url"), size: 999_999 },
          },
          {
            partId: "",
            mimeType: "application/pdf",
            filename: "",
            headers: [{ name: "Content-Disposition", value: "attachment" }],
            body: { data: inlineBytes.toString("base64url"), size: 1 },
          },
        ],
      }),
    );
    expect(validParsed.ok).toBe(true);
    if (validParsed.ok) {
      expect(validParsed.message.bodyText).toBe("Caf\u00e9 notice");
      expect(validParsed.message.attachments).toHaveLength(2);
      expect(validParsed.message.attachments[0]?.sizeBytes).toBe(
        inlineBytes.byteLength,
      );
      expect(validParsed.message.attachments[1]?.sizeBytes).toBe(
        inlineBytes.byteLength,
      );
      expect(validParsed.message.attachments[0]?.key).toEqual({
        kind: "mime",
        partId: "inline-0",
      });
      expect(validParsed.message.attachments[1]?.key).toEqual({
        kind: "mime",
        partId: "inline-1",
      });
    }

    const source = buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        dkimPolicy: "require-gmail-topmost",
      },
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: unusedPrograms,
      gogExecutable: boundaryContract.boundary.path(join(root, "bin", "gog")),
    });
    for (const encodedData of ["", "bad$$$data", "A"]) {
      const badDl = await source.downloadAttachment({
        target: {
          sourceMessageId: msgId,
          key: { kind: "mime", partId: "inline-0" },
          payload: { kind: "inline", encodedData },
          filename: "doc.pdf",
          contentType: "application/pdf",
          sizeBytes: 4,
        },
        outputPath: join(root, "bad-dl.pdf"),
        maxBytes: mustParse(ByteLimit.parse(1024)),
        signal: new AbortController().signal,
      });
      expect(badDl.ok, encodedData || "empty").toBe(false);
    }

    const underDl = await source.downloadAttachment({
      target: {
        sourceMessageId: msgId,
        key: { kind: "mime", partId: "inline-0" },
        payload: {
          kind: "inline",
          encodedData: Buffer.alloc(64, 0x42).toString("base64url"),
        },
        filename: "big.bin",
        contentType: "application/octet-stream",
        sizeBytes: 1,
      },
      outputPath: join(root, "under-dl.bin"),
      maxBytes: mustParse(ByteLimit.parse(16)),
      signal: new AbortController().signal,
    });
    expect(underDl.ok).toBe(false);

    const overDl = await source.downloadAttachment({
      target: {
        sourceMessageId: msgId,
        key: { kind: "mime", partId: "inline-0" },
        payload: {
          kind: "inline",
          encodedData: Buffer.from("tiny", "utf8").toString("base64url"),
        },
        filename: "tiny.bin",
        contentType: "application/octet-stream",
        sizeBytes: 999_999,
      },
      outputPath: join(root, "over-dl.bin"),
      maxBytes: mustParse(ByteLimit.parse(16)),
      signal: new AbortController().signal,
    });
    expect(overDl.ok).toBe(true);
    if (overDl.ok) expect(overDl.bytes).toBe(4);
  });

  test("rejects non-string body.data while allowing absent body.data on containers and remote attachments", () => {
    const msgId = mustParse(SourceMessageId.parse("msg_bad_data"));
    const makePayload = (payload: Record<string, unknown>) =>
      JSON.stringify({
        message: {
          id: "msg_bad_data",
          internalDate: String(windowStart.value + 1_000),
          labelIds: ["INBOX"],
          payload,
        },
      });

    for (const badData of [12345, null, { nested: true }, ["abc"]]) {
      const textParsed = readProgramMailMessage(
        msgId,
        makePayload({
          mimeType: "text/plain",
          headers: [],
          body: { data: badData, size: 5 },
        }),
      );
      expect(textParsed.ok, JSON.stringify(badData)).toBe(false);
      if (!textParsed.ok) {
        expect(textParsed.reason).toContain("body.data must be a string");
        expect(textParsed.reason).toContain("Repair:");
      }
    }

    const containerAndRemote = readProgramMailMessage(
      msgId,
      makePayload({
        mimeType: "multipart/mixed",
        headers: [],
        body: { size: 0 },
        parts: [
          {
            partId: "1",
            mimeType: "application/pdf",
            filename: "doc.pdf",
            headers: [
              {
                name: "Content-Disposition",
                value: 'attachment; filename="doc.pdf"',
              },
            ],
            body: { attachmentId: "att_remote_1", size: 42 },
          },
        ],
      }),
    );
    expect(containerAndRemote.ok).toBe(true);
  });

  test("assigns distinct key.partId values to two inline attachments sharing the same filename and empty partId", () => {
    const msgId = mustParse(SourceMessageId.parse("msg_dup_name"));
    const pdfA = Buffer.from("%PDF-A", "utf8").toString("base64url");
    const pdfB = Buffer.from("%PDF-B", "utf8").toString("base64url");
    const parsed = readProgramMailMessage(
      msgId,
      JSON.stringify({
        message: {
          id: "msg_dup_name",
          internalDate: String(windowStart.value + 1_000),
          labelIds: ["INBOX"],
          payload: {
            mimeType: "multipart/mixed",
            headers: [],
            parts: [
              {
                partId: "",
                mimeType: "application/pdf",
                filename: "notice.pdf",
                headers: [
                  {
                    name: "Content-Disposition",
                    value: 'attachment; filename="notice.pdf"',
                  },
                ],
                body: { data: pdfA, size: 6 },
              },
              {
                partId: "",
                mimeType: "application/pdf",
                filename: "notice.pdf",
                headers: [
                  {
                    name: "Content-Disposition",
                    value: 'attachment; filename="notice.pdf"',
                  },
                ],
                body: { data: pdfB, size: 6 },
              },
            ],
          },
        },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.attachments).toHaveLength(2);
    expect(parsed.message.attachments[0]?.filename).toBe("notice.pdf");
    expect(parsed.message.attachments[1]?.filename).toBe("notice.pdf");
    expect(parsed.message.attachments[0]?.key).toEqual({
      kind: "mime",
      partId: "inline-0",
    });
    expect(parsed.message.attachments[1]?.key).toEqual({
      kind: "mime",
      partId: "inline-1",
    });
    expect(parsed.message.attachments[0]?.key).not.toEqual(
      parsed.message.attachments[1]?.key,
    );
  });
});
