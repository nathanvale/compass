import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type {
  ProgramRequest,
  ProgramResult,
  ProgramsCapability,
} from "agent-cli-kernel";
import { contractFor } from "agent-cli-kernel";
import { commands } from "../src/commands.ts";
import { buildProgramMailSource } from "../src/mail/program-source.ts";
import { EpochMs, MailAddress, SchoolDomain } from "../src/mail/rules.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];
const boundaryContract = contractFor({
  cli: "compass",
  commands,
});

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

function makeResult(exitCode: number, stdout: string): ProgramResult {
  return {
    exitCode,
    stdout,
    stderr: "",
    outputTruncated: false,
    terminationConfirmed: true,
  };
}

function makePrograms(
  handler: (request: ProgramRequest) => ProgramResult,
): ProgramsCapability {
  return {
    inspect: (request) => Promise.resolve(handler(request)),
    supplied: () => Promise.reject(new Error("unexpected supplied call")),
    domain: (recorded) => ({
      effect: recorded.effect,
      start: () => Promise.reject(new Error("unexpected domain call")),
    }),
  };
}

describe("gog auth doctor scoping and Gmail sender search query", () => {
  test("passes mail status when only unrelated gog clients fail and fails closed on target or global failures", async () => {
    const root = testFolder("compass-gog-doctor-");
    tempFolders.push(root);
    let doctorBody = JSON.stringify({
      status: "error",
      checks: [
        { name: "keyring.open", status: "ok" },
        { name: "tokens", status: "ok" },
        { name: "credentials.default", status: "error" },
        { name: "credentials.personal", status: "ok" },
        { name: "refresh.default.parent@example.com", status: "error" },
        { name: "refresh.personal.parent@example.com", status: "ok" },
      ],
    });
    const source = buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        client: "personal",
        dkimPolicy: "require-gmail-topmost",
      },
      environment: { HOME: root, PATH: join(root, "bin") },
      programs: makePrograms(() => makeResult(0, doctorBody)),
      gogExecutable: boundaryContract.boundary.path(join(root, "bin", "gog")),
    });

    const healthy = await source.checkHealth({
      signal: new AbortController().signal,
    });
    expect(healthy.ok).toBe(true);

    doctorBody = JSON.stringify({
      status: "error",
      checks: [
        { name: "keyring.open", status: "ok" },
        { name: "credentials.default", status: "error" },
        { name: "credentials.personal", status: "ok" },
        { name: "refresh.personal.parent@example.com", status: "error" },
      ],
    });
    const badRefresh = await source.checkHealth({
      signal: new AbortController().signal,
    });
    expect(badRefresh.ok).toBe(false);
    if (!badRefresh.ok) {
      expect(badRefresh.causeCode).toBe(
        "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
      );
    }

    doctorBody = JSON.stringify({
      status: "error",
      checks: [
        { name: "keyring.open", status: "ok" },
        { name: "credentials.default", status: "error" },
        { name: "credentials.personal", status: "ok" },
        { name: "refresh.default.parent@example.com", status: "error" },
      ],
    });
    const missingRefresh = await source.checkHealth({
      signal: new AbortController().signal,
    });
    expect(missingRefresh.ok).toBe(false);

    doctorBody = JSON.stringify({
      status: "error",
      checks: [
        { name: "keyring.open", status: "error" },
        { name: "credentials.personal", status: "ok" },
        { name: "refresh.personal.parent@example.com", status: "ok" },
      ],
    });
    const badKeyring = await source.checkHealth({
      signal: new AbortController().signal,
    });
    expect(badKeyring.ok).toBe(false);
  });

  test("scopes Gmail window search query to compass@compass.email and deduplicated directSchoolDomains", async () => {
    const root = testFolder("compass-gog-query-");
    tempFolders.push(root);
    const queries: string[] = [];
    const programs = makePrograms((request) => {
      const idx = request.args.indexOf("search");
      if (idx >= 0) queries.push(request.args[idx + 1] ?? "");
      return makeResult(0, JSON.stringify({ messages: [], nextPageToken: "" }));
    });
    const gogExecutable = boundaryContract.boundary.path(
      join(root, "bin", "gog"),
    );
    const window = {
      effectiveSinceMs: mustParse(EpochMs.parse(1_767_225_600_000)),
      untilMs: mustParse(EpochMs.parse(1_767_830_400_000)),
    };

    const withDomains = buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        client: "personal",
        dkimPolicy: "require-gmail-topmost",
      },
      directSchoolDomains: [
        mustParse(SchoolDomain.parse("school-a.example")),
        mustParse(SchoolDomain.parse("school-a.example")),
        mustParse(SchoolDomain.parse("school-b.example")),
      ],
      environment: { HOME: root, PATH: join(root, "bin") },
      programs,
      gogExecutable,
    });
    expect(
      (
        await withDomains.readWindow({
          window,
          signal: new AbortController().signal,
        })
      ).ok,
    ).toBe(true);
    expect(queries[0]).toBe(
      "(from:compass@compass.email OR from:school-a.example OR from:school-b.example) after:1767139200 before:1767916800",
    );

    const relayOnly = buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        dkimPolicy: "require-gmail-topmost",
      },
      environment: { HOME: root, PATH: join(root, "bin") },
      programs,
      gogExecutable,
    });
    expect(
      (
        await relayOnly.readWindow({
          window,
          signal: new AbortController().signal,
        })
      ).ok,
    ).toBe(true);
    expect(queries[1]).toBe(
      "from:compass@compass.email after:1767139200 before:1767916800",
    );
  });
});
