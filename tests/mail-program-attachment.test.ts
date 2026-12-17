import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

function makeGogPath(root: string): ParsedPath {
  return boundaryContract.boundary.path(join(root, "bin", "gog"));
}

function createProgramsStub(
  handler: (request: ProgramRequest) => ProgramResult,
): {
  readonly requests: ProgramRequest[];
  readonly programs: ProgramsCapability;
} {
  const requests: ProgramRequest[] = [];
  return {
    requests,
    programs: {
      inspect: (request) => {
        requests.push(request);
        return Promise.resolve(handler(request));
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
        attachmentId: "att_01",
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
        attachmentId: "att_missing",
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
    const result = await buildProgramMailSource({
      provider: baseProvider,
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: stub.programs,
      gogExecutable: makeGogPath(root),
    }).readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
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
    const result = await buildProgramMailSource({
      provider: baseProvider,
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: stub.programs,
      gogExecutable: makeGogPath(root),
    }).readWindow({
      window: { effectiveSinceMs: windowStart, untilMs: windowEnd },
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
    const result = await buildProgramMailSource({
      provider: baseProvider,
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: stub.programs,
      gogExecutable: makeGogPath(root),
    }).checkHealth({ signal: new AbortController().signal });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.causeCode).toBe("DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED");
    }
  });
});
