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
import type {
  ProgramRequest,
  ProgramResult,
  ProgramsCapability,
} from "agent-cli-kernel";
import { contractFor } from "agent-cli-kernel";
import { commands } from "../src/commands.ts";
import {
  ByteLimit,
  EpochMs,
  MailAddress,
  SourceMessageId,
} from "../src/mail-config.ts";
import { buildProgramMailSource } from "../src/mail-program-source.ts";
import { readProgramMailMessage } from "../src/mail-message.ts";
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
const windowEnd = mustParse(EpochMs.parse(1_765_958_400_000));

function makeStub(
  handler: (request: ProgramRequest) => ProgramResult | Promise<ProgramResult>,
): {
  readonly requests: ProgramRequest[];
  readonly programs: ProgramsCapability;
} {
  const requests: ProgramRequest[] = [];
  return {
    requests,
    programs: {
      inspect: async (request) => {
        requests.push(request);
        return await handler(request);
      },
      supplied: () => Promise.reject(new Error("unexpected supplied call")),
      domain: (recorded) => ({
        effect: recorded.effect,
        start: () => Promise.reject(new Error("unexpected domain call")),
      }),
    },
  };
}

const makeResult = (
  exitCode: number,
  stdout: string,
  stderr = "",
): ProgramResult => ({
  stdout,
  stderr,
  exitCode,
  terminationConfirmed: true,
  outputTruncated: false,
});

describe("buildProgramMailSource exit-code and argument rules", () => {
  test("maps complete gog v0.48.1 exit-code matrix, search exit 3 empty, and get exit 5 per-message failure", async () => {
    const root = testFolder("compass-30-gog-exits-");
    tempFolders.push(root);
    const gogExecutable = boundaryContract.boundary.path(
      join(root, "bin", "gog"),
    );
    const baseEnv = { HOME: root, PATH: join(root, "bin") };
    const provider = {
      kind: "gog" as const,
      account: mustParse(MailAddress.parse("parent@example.com")),
      dkimPolicy: "require-gmail-topmost" as const,
    };

    const healthCases: readonly {
      readonly label: string;
      readonly result: ProgramResult;
      readonly expected:
        | "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE"
        | "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED"
        | "TRANSIENT_COMPASS_MAIL_UNAVAILABLE";
    }[] = [
      {
        label: "exit 0 auth doctor error",
        result: makeResult(0, '{"status":"error","checks":[]}'),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 1 keyring password stderr",
        result: makeResult(
          1,
          "",
          "no TTY available for keyring file backend; set GOG_KEYRING_PASSWORD",
        ),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 1 generic stderr",
        result: makeResult(
          1,
          '{"error":{"class":"error","code":1,"message":"unexpected EOF"}}',
          "unexpected EOF",
        ),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 2 usage",
        result: makeResult(2, "", "unknown flag"),
        expected: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      },
      {
        label: "exit 4 auth_required",
        result: makeResult(4, "", "auth_required"),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 5 on health",
        result: makeResult(5, "", "not_found"),
        expected: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      },
      {
        label: "exit 6 permission_denied",
        result: makeResult(6, "", "permission_denied"),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 7 rate_limited",
        result: makeResult(7, "", "rate_limited"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 8 retryable",
        result: makeResult(8, "", "retryable"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 10 config",
        result: makeResult(10, "", "missing credentials.json"),
        expected: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      },
      {
        label: "exit 11 orphaned",
        result: makeResult(11, "", "orphaned"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 130 cancelled",
        result: makeResult(130, "", "cancelled"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
    ];

    for (const c of healthCases) {
      const { programs } = makeStub(() => c.result);
      const res = await buildProgramMailSource({
        provider,
        environment: baseEnv,
        programs,
        gogExecutable,
      }).checkHealth({ signal: new AbortController().signal });
      expect(res.ok, c.label).toBe(false);
      if (!res.ok) expect(res.causeCode, c.label).toBe(c.expected);
    }

    const emptyStub = makeStub(() =>
      makeResult(
        3,
        '{"count":0,"has_more":false,"nextPageToken":"","messages":[]}',
      ),
    );
    const emptyRes = await buildProgramMailSource({
      provider,
      environment: baseEnv,
      programs: emptyStub.programs,
      gogExecutable,
    }).readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
      signal: new AbortController().signal,
    });
    expect(emptyRes.ok).toBe(true);
    if (emptyRes.ok) {
      expect(emptyRes.messages).toEqual([]);
      expect(emptyRes.failures).toEqual([]);
    }

    const poisonStub = makeStub((request) => {
      if (request.args.includes("gmail.messages.search")) {
        return makeResult(
          0,
          JSON.stringify({
            count: 2,
            has_more: false,
            nextPageToken: "",
            messages: [
              { id: "msg_gone", threadId: "thr_1" },
              { id: "msg_ok", threadId: "thr_2" },
            ],
          }),
        );
      }
      if (request.args.includes("msg_gone")) {
        return makeResult(
          5,
          '{"error":{"class":"not_found","code":5,"message":"404"}}',
          "not_found",
        );
      }
      return makeResult(
        0,
        JSON.stringify({
          message: {
            id: "msg_ok",
            internalDate: String(windowStart.value + 1_000),
            labelIds: ["INBOX"],
            payload: {
              mimeType: "text/plain",
              headers: [
                { name: "From", value: "Compass <compass@compass.email>" },
                { name: "Subject", value: "Subject msg_ok" },
                { name: "Message-ID", value: "<msg_ok@compass.email>" },
              ],
              body: {
                size: 11,
                data: Buffer.from("Body msg_ok", "utf8").toString("base64url"),
              },
            },
          },
        }),
      );
    });
    const poisonRes = await buildProgramMailSource({
      provider,
      environment: baseEnv,
      programs: poisonStub.programs,
      gogExecutable,
    }).readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
      signal: new AbortController().signal,
    });
    expect(poisonRes.ok).toBe(true);
    if (poisonRes.ok) {
      expect(poisonRes.messages.map((m) => m.sourceMessageId.value)).toEqual([
        "msg_ok",
      ]);
      expect(poisonRes.failures).toHaveLength(1);
      expect(poisonRes.failures[0]?.sourceMessageId.value).toBe("msg_gone");
    }

    const dashStub = makeStub(() => makeResult(0, "{}"));
    const dashSource = buildProgramMailSource({
      provider,
      environment: baseEnv,
      programs: dashStub.programs,
      gogExecutable,
    });
    const dashRes = await dashSource.downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
        key: { kind: "mime", partId: "1" },
        payload: { kind: "remote", attachmentId: "--inject" },
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 16,
      },
      outputPath: join(root, "out.pdf"),
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(dashRes.ok).toBe(false);
    if (!dashRes.ok) {
      expect(dashRes.reason).toContain("attachmentId");
      expect(dashRes.reason).toContain("Repair:");
    }
    const emptyIdRes = await dashSource.downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
        key: { kind: "mime", partId: "1" },
        payload: { kind: "remote", attachmentId: "" },
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 16,
      },
      outputPath: join(root, "out.pdf"),
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(emptyIdRes.ok).toBe(false);
    if (!emptyIdRes.ok) {
      expect(emptyIdRes.reason).toContain("attachmentId");
      expect(emptyIdRes.reason).toContain("Repair:");
    }
    const badOutRes = await dashSource.downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
        key: { kind: "mime", partId: "1" },
        payload: { kind: "remote", attachmentId: "att_valid" },
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 16,
      },
      outputPath: "--bad-out",
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(badOutRes.ok).toBe(false);
    if (!badOutRes.ok) {
      expect(badOutRes.reason).toContain("outputPath");
      expect(badOutRes.reason).toContain("Repair:");
    }
    expect(dashStub.requests).toHaveLength(0);
  });

  test("refuses when downloadStagedAttachment parent directory cannot be fsynced due to symlink", async () => {
    const root = testFolder("compass-30-gog-dirsync-");
    tempFolders.push(root);
    const realOut = join(root, "real-out");
    const linkOut = join(root, "link-out");
    mkdirSync(realOut, { recursive: true });
    const existingDoc = join(realOut, "doc.pdf");
    writeFileSync(existingDoc, "ORIGINAL_UNTOUCHED");
    symlinkSync(realOut, linkOut);
    const stub = makeStub((request) => {
      const targetOut = request.args[request.args.indexOf("--out") + 1] ?? "";
      writeFileSync(targetOut, "PDF_BYTES");
      return makeResult(0, JSON.stringify({ bytes: 9, path: targetOut }));
    });
    const res = await buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        dkimPolicy: "require-gmail-topmost",
      },
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: stub.programs,
      gogExecutable: boundaryContract.boundary.path(join(root, "bin", "gog")),
    }).downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
        key: { kind: "mime", partId: "1" },
        payload: { kind: "remote", attachmentId: "att_01" },
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 9,
      },
      outputPath: join(linkOut, "doc.pdf"),
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(res.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
    if (!res.ok) {
      expect(res.causeCode).toBe("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE");
      expect(res.reason).toContain("ELOOP");
    }
    expect(readFileSync(existingDoc, "utf8")).toBe("ORIGINAL_UNTOUCHED");
    expect(readdirSync(realOut)).toEqual(["doc.pdf"]);
  });

  test("rejects dash-prefixed and control-char attachmentId as GOG_PARSE_FAILED", async () => {
    const root = testFolder("compass-30-gog-bad-attid-");
    tempFolders.push(root);
    const msgId = mustParse(SourceMessageId.parse("msg_rules"));
    for (const badId of ["-ANGjdJ8_bad", "att\nctrl"]) {
      const malformedPayload = JSON.stringify({
        message: {
          id: "msg_rules",
          internalDate: String(windowStart.value + 1_000),
          labelIds: ["INBOX"],
          payload: {
            mimeType: "multipart/mixed",
            headers: [],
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
                body: { attachmentId: badId, size: 10 },
              },
            ],
          },
        },
      });
      const parsed = readProgramMailMessage(msgId, malformedPayload);
      expect(parsed.ok, badId).toBe(false);
      if (!parsed.ok) {
        expect(parsed.reason, badId).toContain("attachmentId");
        expect(parsed.reason, badId).toContain("Repair:");
      }

      const stub = makeStub((request) => {
        if (request.args.includes("gmail.messages.search")) {
          return makeResult(
            0,
            JSON.stringify({
              count: 1,
              has_more: false,
              nextPageToken: "",
              messages: [{ id: "msg_rules", threadId: "thr_1" }],
            }),
          );
        }
        return makeResult(0, malformedPayload);
      });
      const win = await buildProgramMailSource({
        provider: {
          kind: "gog",
          account: mustParse(MailAddress.parse("parent@example.com")),
          dkimPolicy: "require-gmail-topmost",
        },
        environment: { HOME: root, PATH: join(root, "bin") },
        programs: stub.programs,
        gogExecutable: boundaryContract.boundary.path(join(root, "bin", "gog")),
      }).readWindow({
        window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
        signal: new AbortController().signal,
      });
      expect(win.ok, badId).toBe(true);
      if (win.ok) {
        expect(win.messages, badId).toEqual([]);
        expect(win.failures, badId).toHaveLength(1);
        expect(win.failures[0]?.sourceMessageId.value, badId).toBe("msg_rules");
        expect(win.failures[0]?.code, badId).toBe("GOG_PARSE_FAILED");
      }
    }
  });
});
