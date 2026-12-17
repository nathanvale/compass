import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type {
  ParsedPath,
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

function makeSyntheticGogPath(root: string): ParsedPath {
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

function makeSimpleGetJson(id: string, internalDateMs: number): string {
  return JSON.stringify({
    attachments: [],
    body: `Body ${id}`,
    headers: {
      bcc: "",
      cc: "",
      date: new Date(internalDateMs).toUTCString(),
      from: "Compass <compass@compass.email>",
      in_reply_to: "",
      message_id: `<${id}@compass.email>`,
      references: "",
      reply_to: "",
      subject: `Subject ${id}`,
      to: "parent@example.com",
    },
    message: {
      id,
      threadId: `thr_${id}`,
      historyId: "100",
      internalDate: String(internalDateMs),
      labelIds: ["INBOX"],
      sizeEstimate: 512,
      snippet: `Body ${id}`,
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: "Compass <compass@compass.email>" },
          { name: "Subject", value: `Subject ${id}` },
          { name: "Message-ID", value: `<${id}@compass.email>` },
        ],
        body: {
          size: 10,
          data: Buffer.from(`Body ${id}`, "utf8").toString("base64url"),
        },
      },
    },
  });
}

function okProgram(stdout: string, exitCode = 0): ProgramResult {
  return {
    stdout,
    stderr: "",
    exitCode,
    terminationConfirmed: true,
    outputTruncated: false,
  };
}

function errProgram(
  exitCode: number,
  stderr: string,
  stdout = "",
): ProgramResult {
  return {
    stdout,
    stderr,
    exitCode,
    terminationConfirmed: true,
    outputTruncated: false,
  };
}

describe("buildProgramMailSource gog v0.48.1 contract", () => {
  test("paginates > 10 messages across 2 pages with --ids-only --max 500, --page <cursor>, strict argv, and env allowlist", async () => {
    const root = createTempFolder("compass-30-gog-pages-");
    const gogHome = join(root, "gog-home");
    const page1Ids = Array.from(
      { length: 10 },
      (_, i) => `msg_${String(i + 1).padStart(2, "0")}`,
    );
    const page2Ids = ["msg_11", "msg_12"];
    const { requests, programs } = createProgramsStub((request) => {
      if (request.args.includes("gmail.messages.search")) {
        const isPage2 = request.args.includes("--page");
        const ids = isPage2 ? page2Ids : page1Ids;
        return okProgram(
          JSON.stringify({
            count: ids.length,
            has_more: !isPage2,
            nextPageToken: isPage2 ? "" : "cursor-page-2",
            messages: ids.map((id) => ({ id, threadId: `thr_${id}` })),
          }),
        );
      }
      const id = request.args[request.args.indexOf("get") + 1] ?? "";
      return okProgram(makeSimpleGetJson(id, windowStart.value + 1_000));
    });

    const source = buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        client: "compass-ro",
        dkimPolicy: "require-gmail-topmost",
      },
      environment: {
        HOME: root,
        PATH: join(root, "bin"),
        GOG_HOME: gogHome,
        GOG_GMAIL_USE_INDEXED_ATTACHMENT_IDS: "1",
        UNRELATED_SECRET: "top-secret-value",
      },
      programs,
      gogExecutable: makeSyntheticGogPath(root),
    });

    const result = await source.readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toHaveLength(12);

    const searchRequests = requests.filter((r) =>
      r.args.includes("gmail.messages.search"),
    );
    expect(searchRequests).toHaveLength(2);
    expect(searchRequests[0]?.args).toContain("--ids-only");
    expect(searchRequests[0]?.args).toContain("--max");
    expect(searchRequests[0]?.args).toContain("500");
    expect(searchRequests[0]?.args).not.toContain("--page");
    expect(searchRequests[1]?.args).toContain("--page");
    expect(searchRequests[1]?.args).toContain("cursor-page-2");

    for (const req of requests) {
      expect(req.args).toContain("--readonly");
      expect(req.args).toContain("--gmail-no-send");
      expect(req.args).toContain("--no-input");
      expect(req.args).toContain("--json");
      expect(req.args).toContain("--account");
      expect(req.args).toContain("parent@example.com");
      expect(req.args).toContain("--client");
      expect(req.args).toContain("compass-ro");
      expect(req.args).not.toContain("--sanitize-content");
      expect(req.args).not.toContain("--wrap-untrusted");
      expect(req.outputLimitBytes).toBe(16 * 1024 * 1024);
      expect(req.environment?.GOG_HOME).toBe(gogHome);
      expect(
        req.environment?.GOG_GMAIL_USE_INDEXED_ATTACHMENT_IDS,
      ).toBeUndefined();
      expect(req.environment?.UNRELATED_SECRET).toBeUndefined();
    }
  });

  test("refuses maxSearchPages overflow with DOMAIN_COMPASS_WINDOW_TRUNCATED", async () => {
    const root = createTempFolder("compass-30-gog-maxpages-");
    let page = 0;
    const { programs } = createProgramsStub(() => {
      page += 1;
      return okProgram(
        JSON.stringify({
          count: 1,
          has_more: true,
          nextPageToken: `cursor-${String(page)}`,
          messages: [{ id: `msg_${String(page)}`, threadId: "thr_1" }],
        }),
      );
    });

    const source = buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        dkimPolicy: "require-gmail-topmost",
      },
      environment: { HOME: root, PATH: join(root, "bin") },
      programs,
      gogExecutable: makeSyntheticGogPath(root),
      maxSearchPages: 2,
    });

    const result = await source.readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.causeCode).toBe("DOMAIN_COMPASS_WINDOW_TRUNCATED");
    }
  });

  test("refuses kernel outputTruncated and repeated nextPageToken with TRANSIENT_COMPASS_MAIL_UNAVAILABLE", async () => {
    const root = createTempFolder("compass-30-gog-trunc-");
    const gogExecutable = makeSyntheticGogPath(root);
    const baseEnv = { HOME: root, PATH: join(root, "bin") };
    const provider = {
      kind: "gog" as const,
      account: mustParse(MailAddress.parse("parent@example.com")),
      dkimPolicy: "require-gmail-topmost" as const,
    };

    const truncatedStub = createProgramsStub(() => ({
      ...okProgram(
        '{"count":0,"has_more":false,"nextPageToken":"","messages":[]}',
      ),
      outputTruncated: true,
    }));
    const truncatedResult = await buildProgramMailSource({
      provider,
      environment: baseEnv,
      programs: truncatedStub.programs,
      gogExecutable,
    }).readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
      signal: new AbortController().signal,
    });
    expect(truncatedResult.ok).toBe(false);
    if (!truncatedResult.ok) {
      expect(truncatedResult.causeCode).toBe(
        "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      );
    }

    const loopStub = createProgramsStub(() =>
      okProgram(
        JSON.stringify({
          count: 1,
          has_more: true,
          nextPageToken: "same-cursor",
          messages: [{ id: "msg_1", threadId: "thr_1" }],
        }),
      ),
    );
    const loopResult = await buildProgramMailSource({
      provider,
      environment: baseEnv,
      programs: loopStub.programs,
      gogExecutable,
    }).readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
      signal: new AbortController().signal,
    });
    expect(loopResult.ok).toBe(false);
    if (!loopResult.ok) {
      expect(loopResult.causeCode).toBe("TRANSIENT_COMPASS_MAIL_UNAVAILABLE");
    }
  });

  test("maps complete gog v0.48.1 exit-code matrix, search exit 3 empty, and get exit 5 per-message failure", async () => {
    const root = createTempFolder("compass-30-gog-exits-");
    const gogExecutable = makeSyntheticGogPath(root);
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
        result: okProgram('{"status":"error","checks":[]}'),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 1 keyring password stderr",
        result: errProgram(
          1,
          "no TTY available for keyring file backend; set GOG_KEYRING_PASSWORD",
        ),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 1 generic stderr",
        result: errProgram(
          1,
          "unexpected EOF",
          '{"error":{"class":"error","code":1,"message":"unexpected EOF"}}',
        ),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 2 usage",
        result: errProgram(2, "unknown flag"),
        expected: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      },
      {
        label: "exit 4 auth_required",
        result: errProgram(4, "auth_required"),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 5 on health",
        result: errProgram(5, "not_found"),
        expected: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      },
      {
        label: "exit 6 permission_denied",
        result: errProgram(6, "permission_denied"),
        expected: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      },
      {
        label: "exit 7 rate_limited",
        result: errProgram(7, "rate_limited"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 8 retryable",
        result: errProgram(8, "retryable"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 10 config",
        result: errProgram(10, "missing credentials.json"),
        expected: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      },
      {
        label: "exit 11 orphaned",
        result: errProgram(11, "orphaned"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
      {
        label: "exit 130 cancelled",
        result: errProgram(130, "cancelled"),
        expected: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
      },
    ];

    for (const c of healthCases) {
      const { programs } = createProgramsStub(() => c.result);
      const res = await buildProgramMailSource({
        provider,
        environment: baseEnv,
        programs,
        gogExecutable,
      }).checkHealth({ signal: new AbortController().signal });
      expect(res.ok, c.label).toBe(false);
      if (!res.ok) expect(res.causeCode, c.label).toBe(c.expected);
    }

    const emptyStub = createProgramsStub(() =>
      okProgram(
        '{"count":0,"has_more":false,"nextPageToken":"","messages":[]}',
        3,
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

    const poisonStub = createProgramsStub((request) => {
      if (request.args.includes("gmail.messages.search")) {
        return okProgram(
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
        return errProgram(
          5,
          "not_found",
          '{"error":{"class":"not_found","code":5,"message":"404"}}',
        );
      }
      return okProgram(makeSimpleGetJson("msg_ok", windowStart.value + 1_000));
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

    const dashStub = createProgramsStub(() => okProgram("{}"));
    const dashRes = await buildProgramMailSource({
      provider,
      environment: baseEnv,
      programs: dashStub.programs,
      gogExecutable,
    }).downloadAttachment({
      target: {
        sourceMessageId: mustParse(SourceMessageId.parse("msg_01")),
        key: { kind: "mime", partId: "1" },
        attachmentId: "--inject",
        filename: "doc.pdf",
        contentType: "application/pdf",
        sizeBytes: 16,
      },
      outputPath: join(root, "out.pdf"),
      maxBytes: mustParse(ByteLimit.parse(1024)),
      signal: new AbortController().signal,
    });
    expect(dashRes.ok).toBe(false);
    expect(dashStub.requests).toHaveLength(0);
  });
});
