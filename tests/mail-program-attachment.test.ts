import { afterEach, describe, expect, test } from "bun:test";
import {
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  ParsedPath,
  ProgramRequest,
  ProgramResult,
  ProgramsCapability,
} from "agent-cli-kernel";
import { contractFor } from "agent-cli-kernel";
import type { MailAttachmentTarget } from "../src/mail-attachment.ts";
import { commands } from "../src/commands.ts";
import {
  ByteLimit,
  EpochMs,
  MailAddress,
  SourceMessageId,
} from "../src/mail-config.ts";
import { buildProgramMailSource } from "../src/mail-program-source.ts";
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

const boundaryContract = contractFor({ cli: "compass", commands });
const windowStart = mustParse(EpochMs.parse(1_765_872_000_000));
const windowEnd = mustParse(EpochMs.parse(1_765_958_400_000));

function makeGogPath(root: string): ParsedPath {
  return boundaryContract.boundary.path(join(root, "bin", "gog"));
}

function createProgramsStub(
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

function okResult(stdout: string, exitCode = 0): ProgramResult {
  return {
    stdout,
    stderr: "",
    exitCode,
    terminationConfirmed: true,
    outputTruncated: false,
  };
}

const baseProvider = {
  kind: "gog" as const,
  account: mustParse(MailAddress.parse("parent@example.com")),
  dkimPolicy: "require-gmail-topmost" as const,
};

const makeSource = (root: string, programs: ProgramsCapability) =>
  buildProgramMailSource({
    provider: baseProvider,
    environment: { HOME: root, PATH: join(root, "bin") },
    programs,
    gogExecutable: makeGogPath(root),
  });

const defaultWindow = { effectiveSinceMs: windowStart, untilMs: windowEnd };

describe("buildProgramMailSource attachment and input guards", () => {
  test("refuses pre-existing symlink outputPath before invoking gog and leaves target untouched", async () => {
    const root = createTempFolder("compass-30-gog-symout-");
    const victimPath = join(root, "victim.txt");
    writeFileSync(victimPath, "ORIGINAL_SECRET_CONTENT");
    const outLink = join(root, "out.pdf");
    symlinkSync(victimPath, outLink);

    const stub = createProgramsStub((request) => {
      const targetOut = request.args[request.args.indexOf("--out") + 1] ?? "";
      writeFileSync(targetOut, "OVERWRITTEN_BY_GOG");
      return okResult(
        JSON.stringify({ bytes: 18, cached: false, path: targetOut }),
      );
    });

    const result = await buildProgramMailSource({
      provider: baseProvider,
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: stub.programs,
      gogExecutable: makeGogPath(root),
    }).downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
        key: { kind: "mime", partId: "1" },
        payload: { kind: "remote", attachmentId: "att_01" },
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 18,
      },
      outputPath: outLink,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
    expect(readFileSync(victimPath, "utf8")).toBe("ORIGINAL_SECRET_CONTENT");
    if (!result.ok) {
      expect(result.causeCode).toBe("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE");
      expect(result.failureKind).toBe("systemic");
    }
  });

  test("tags downloadAttachment exit 5 with failureKind per-message-not-found", async () => {
    const root = createTempFolder("compass-30-gog-exit5-");
    const stub = createProgramsStub(() => ({
      stdout: '{"error":{"class":"not_found","code":5,"message":"missing"}}',
      stderr: "not_found",
      exitCode: 5,
      terminationConfirmed: true,
      outputTruncated: false,
    }));

    const result = await buildProgramMailSource({
      provider: baseProvider,
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: stub.programs,
      gogExecutable: makeGogPath(root),
    }).downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
        key: { kind: "mime", partId: "1" },
        payload: { kind: "remote", attachmentId: "att_missing" },
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 18,
      },
      outputPath: join(root, "out.pdf"),
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.causeCode).toBe("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE");
      expect(result.failureKind).toBe("per-message-not-found");
    }
  });

  test("fails closed when exit-0 search JSON omits messages array", async () => {
    const root = createTempFolder("compass-30-gog-nomsgs-");
    const stub = createProgramsStub(() => okResult('{"unexpected":true}'));
    const result = await makeSource(root, stub.programs).readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.causeCode).toBe("TRANSIENT_COMPASS_MAIL_UNAVAILABLE");
    }
  });

  test("refuses dash-prefixed nextPageToken before passing --page", async () => {
    const root = createTempFolder("compass-30-gog-dashtoken-");
    const stub = createProgramsStub(() =>
      okResult(
        JSON.stringify({
          count: 1,
          has_more: true,
          nextPageToken: "--inject-flag",
          messages: [{ id: "msg_1", threadId: "thr_1" }],
        }),
      ),
    );
    const result = await makeSource(root, stub.programs).readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(1);
    if (!result.ok) {
      expect(result.causeCode).toBe("TRANSIENT_COMPASS_MAIL_UNAVAILABLE");
    }
  });

  test("refuses dash-prefixed provider.client before invoking gog", async () => {
    const root = createTempFolder("compass-30-gog-dashclient-");
    const stub = createProgramsStub(() =>
      okResult('{"status":"ok","checks":[]}'),
    );
    const result = await buildProgramMailSource({
      provider: { ...baseProvider, client: "--evil" },
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: stub.programs,
      gogExecutable: makeGogPath(root),
    }).checkHealth({ signal: new AbortController().signal });
    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
    if (!result.ok) {
      expect(result.causeCode).toBe("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE");
    }
  });

  test("refuses auth.doctor status ok when checks[] contains an error entry", async () => {
    const root = createTempFolder("compass-30-gog-doctor-checks-");
    const stub = createProgramsStub(() =>
      okResult(
        JSON.stringify({
          status: "ok",
          checks: [
            {
              name: "keyring.password",
              status: "error",
              message: "missing",
            },
          ],
        }),
      ),
    );
    const result = await makeSource(root, stub.programs).checkHealth({
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.causeCode).toBe("DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED");
    }
  });

  test("fails closed on malformed search row id and non-string nextPageToken", async () => {
    const root = createTempFolder("compass-30-gog-search-malformed-");
    const badRowStub = createProgramsStub(() =>
      okResult(
        JSON.stringify({
          count: 2,
          has_more: false,
          nextPageToken: "",
          messages: [{ id: "msg_1" }, {}],
        }),
      ),
    );
    const badRowResult = await makeSource(root, badRowStub.programs).readWindow(
      { window: defaultWindow, signal: new AbortController().signal },
    );
    expect(badRowResult.ok).toBe(false);
    expect(badRowStub.requests).toHaveLength(1);
    if (!badRowResult.ok)
      expect(badRowResult.causeCode).toBe("TRANSIENT_COMPASS_MAIL_UNAVAILABLE");

    const badTokenStub = createProgramsStub(() =>
      okResult(
        JSON.stringify({
          count: 1,
          has_more: true,
          nextPageToken: 42,
          messages: [{ id: "msg_1" }],
        }),
      ),
    );
    const badTokenResult = await makeSource(
      root,
      badTokenStub.programs,
    ).readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(badTokenResult.ok).toBe(false);
    if (!badTokenResult.ok)
      expect(badTokenResult.causeCode).toBe(
        "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      );
  });

  test("maps programs.inspect startup ENOENT rejection to DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE", async () => {
    const root = createTempFolder("compass-30-gog-enoent-");
    class CodedLaunchError extends Error {
      readonly code: string;
      constructor(message: string, code: string) {
        super(message);
        this.code = code;
      }
    }
    const enoentStub = createProgramsStub(() =>
      Promise.reject(new CodedLaunchError("spawn ENOENT", "ENOENT")),
    );
    const result = await makeSource(root, enoentStub.programs).checkHealth({
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.causeCode).toBe("DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE");
  });

  test("stages gog attachment to fresh sibling path, replaces stale same-length output, and cleans up on failure", async () => {
    const root = createTempFolder("compass-30-gog-staging-");
    const outPath = join(root, "report.pdf");
    writeFileSync(outPath, "STALE_BYTES_1234");
    const freshBytes = Buffer.from("FRESH_BYTES_9876", "utf8");
    const seenOutArgs: string[] = [];
    const target: MailAttachmentTarget = {
      sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
      key: { kind: "mime", partId: "1" },
      payload: { kind: "remote", attachmentId: "att_01" },
      filename: "report.pdf",
      contentType: "application/pdf",
      sizeBytes: freshBytes.length,
    };

    const okStub = createProgramsStub((request) => {
      const targetOut = request.args[request.args.indexOf("--out") + 1] ?? "";
      seenOutArgs.push(targetOut);
      writeFileSync(targetOut, freshBytes);
      return okResult(
        JSON.stringify({
          bytes: freshBytes.length,
          cached: false,
          path: targetOut,
        }),
      );
    });
    const okDownload = await makeSource(
      root,
      okStub.programs,
    ).downloadAttachment({
      target,
      outputPath: outPath,
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(okDownload.ok).toBe(true);
    expect(seenOutArgs).toHaveLength(1);
    expect(seenOutArgs[0]).not.toBe(outPath);
    expect(dirname(seenOutArgs[0] ?? "")).toBe(dirname(outPath));
    expect(readFileSync(outPath)).toEqual(freshBytes);
    expect(readdirSync(root)).toEqual(["report.pdf"]);

    const failStub = createProgramsStub((request) => {
      const targetOut = request.args[request.args.indexOf("--out") + 1] ?? "";
      writeFileSync(targetOut, "OVERSIZED_PAYLOAD_EXCEEDING_LIMIT");
      return okResult(JSON.stringify({ bytes: 33, path: targetOut }));
    });
    const failDownload = await makeSource(
      root,
      failStub.programs,
    ).downloadAttachment({
      target: { ...target, sizeBytes: 10 },
      outputPath: outPath,
      maxBytes: mustParse(ByteLimit.parse(16)),
      signal: new AbortController().signal,
    });
    expect(failDownload.ok).toBe(false);
    expect(readFileSync(outPath)).toEqual(freshBytes);
    expect(readdirSync(root)).toEqual(["report.pdf"]);
  });

  test("rechecks AbortSignal after awaited gog calls and rejects malformed auth.doctor checks", async () => {
    const root = createTempFolder("compass-30-gog-abort-doctor-");
    const controller = new AbortController();
    const abortingStub = createProgramsStub(() => {
      controller.abort();
      return okResult('{"status":"ok","checks":[]}');
    });
    const abortedHealth = await makeSource(
      root,
      abortingStub.programs,
    ).checkHealth({ signal: controller.signal });
    expect(abortedHealth.ok).toBe(false);
    if (!abortedHealth.ok)
      expect(abortedHealth.causeCode).toBe(
        "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      );

    const searchAbort = new AbortController();
    const searchAbortStub = createProgramsStub(() => {
      searchAbort.abort();
      return okResult(
        JSON.stringify({
          count: 1,
          has_more: false,
          nextPageToken: "",
          messages: [{ id: "msg_1" }],
        }),
      );
    });
    const abortedSearch = await makeSource(
      root,
      searchAbortStub.programs,
    ).readWindow({ window: defaultWindow, signal: searchAbort.signal });
    expect(abortedSearch.ok).toBe(false);
    expect(searchAbortStub.requests).toHaveLength(1);
    if (!abortedSearch.ok)
      expect(abortedSearch.causeCode).toBe(
        "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      );

    for (const payload of [
      '{"status":"ok","checks":[{}]}',
      '{"status":"ok"}',
      '{"status":"ok","checks":"none"}',
    ]) {
      const stub = createProgramsStub(() => okResult(payload));
      const res = await makeSource(root, stub.programs).checkHealth({
        signal: new AbortController().signal,
      });
      expect(res.ok, payload).toBe(false);
      if (!res.ok)
        expect(res.causeCode, payload).toBe(
          "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
        );
    }
  });

  test("isolates gog payload exceeding maxMimeDepth (40 nested parts) into GOG_PARSE_FAILED", async () => {
    const root = createTempFolder("compass-30-gog-depth-");
    let nestedPart: Record<string, unknown> = {
      mimeType: "text/plain",
      headers: [],
      body: {
        size: 4,
        data: Buffer.from("leaf", "utf8").toString("base64url"),
      },
    };
    for (let depth = 40; depth >= 1; depth -= 1) {
      nestedPart = {
        mimeType: "multipart/mixed",
        headers: [],
        parts: [nestedPart],
      };
    }
    const stub = createProgramsStub((request) =>
      request.args.includes("gmail.messages.search")
        ? okResult(
            JSON.stringify({
              count: 1,
              has_more: false,
              nextPageToken: "",
              messages: [{ id: "msg_deep" }],
            }),
          )
        : okResult(
            JSON.stringify({
              message: {
                id: "msg_deep",
                internalDate: String(windowStart.value),
                payload: nestedPart,
              },
            }),
          ),
    );
    const res = await makeSource(root, stub.programs).readWindow({
      window: defaultWindow,
      signal: new AbortController().signal,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.messages).toEqual([]);
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]?.code, res.failures[0]?.reason).toBe(
      "GOG_PARSE_FAILED",
    );
  });
});
