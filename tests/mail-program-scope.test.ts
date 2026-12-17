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
import {
  EpochMs,
  MailAddress,
  readMailConfig,
  SchoolDomain,
} from "../src/mail/rules.ts";
import { buildMailSource } from "../src/mail/source.ts";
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

function makeDoctorSource(
  root: string,
  getBody: () => string,
  options?: { readonly client?: string; readonly account?: string },
) {
  return buildProgramMailSource({
    provider: {
      kind: "gog",
      account: mustParse(
        MailAddress.parse(options?.account ?? "parent@example.com"),
      ),
      ...(options?.client === undefined ? {} : { client: options.client }),
      dkimPolicy: "require-gmail-topmost",
    },
    environment: { HOME: root, PATH: join(root, "bin") },
    programs: makePrograms(() => makeResult(0, getBody())),
    gogExecutable: boundaryContract.boundary.path(join(root, "bin", "gog")),
  });
}

async function expectCredentialFailure(
  source: ReturnType<typeof buildProgramMailSource>,
  label: string,
) {
  const result = await source.checkHealth({
    signal: new AbortController().signal,
  });
  expect(result.ok, label).toBe(false);
  if (!result.ok) {
    expect(result.causeCode, label).toBe(
      "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
    );
  }
}

describe("gog auth doctor scoping and Gmail sender search query", () => {
  test("passes mail status when only unrelated gog clients fail and fails closed on target, global, or malformed failures", async () => {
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
    const source = makeDoctorSource(root, () => doctorBody, {
      client: "personal",
    });

    const healthy = await source.checkHealth({
      signal: new AbortController().signal,
    });
    expect(healthy.ok).toBe(true);

    const refusalPayloads: ReadonlyArray<readonly [string, unknown]> = [
      [
        "target refresh error",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "credentials.personal", status: "ok" },
            { name: "refresh.personal.parent@example.com", status: "error" },
          ],
        },
      ],
      [
        "missing target refresh when other refresh errors exist",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "credentials.personal", status: "ok" },
            { name: "refresh.default.parent@example.com", status: "error" },
          ],
        },
      ],
      [
        "status error with zero refresh entries",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "tokens", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "credentials.personal", status: "ok" },
          ],
        },
      ],
      [
        "target credentials error",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "credentials.personal", status: "error" },
            { name: "refresh.personal.parent@example.com", status: "ok" },
          ],
        },
      ],
      [
        "missing target credentials",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "refresh.personal.parent@example.com", status: "ok" },
          ],
        },
      ],
      [
        "global keyring error",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "error" },
            { name: "credentials.personal", status: "ok" },
            { name: "refresh.personal.parent@example.com", status: "ok" },
          ],
        },
      ],
      [
        "target credential warn",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "credentials.personal", status: "warn" },
            { name: "refresh.personal.parent@example.com", status: "ok" },
          ],
        },
      ],
      [
        "target refresh warn",
        {
          status: "error",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "credentials.personal", status: "ok" },
            { name: "refresh.personal.parent@example.com", status: "warn" },
          ],
        },
      ],
      [
        "global check warn",
        {
          status: "ok",
          checks: [
            { name: "tokens", status: "warn" },
            { name: "credentials.personal", status: "ok" },
            { name: "refresh.personal.parent@example.com", status: "ok" },
          ],
        },
      ],
      [
        "top-level warn with unrelated scoped error",
        {
          status: "warn",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "error" },
            { name: "credentials.personal", status: "ok" },
            { name: "refresh.personal.parent@example.com", status: "ok" },
          ],
        },
      ],
      [
        "status ok with only another client scoped checks",
        {
          status: "ok",
          checks: [
            { name: "keyring.open", status: "ok" },
            { name: "credentials.default", status: "ok" },
            { name: "refresh.default.other@example.com", status: "ok" },
          ],
        },
      ],
      [
        "malformed check entry missing name",
        {
          status: "ok",
          checks: [{ status: "ok" }],
        },
      ],
      [
        "malformed check entry non-string name",
        {
          status: "ok",
          checks: [{ name: 42, status: "ok" }],
        },
      ],
    ];

    for (const [label, payload] of refusalPayloads) {
      doctorBody = JSON.stringify(payload);
      await expectCredentialFailure(source, label);
    }
  });

  test("normalizes mixed-case client names and handles omitted default client", async () => {
    const root = testFolder("compass-gog-doctor-case-");
    tempFolders.push(root);
    let doctorBody = JSON.stringify({
      status: "error",
      checks: [
        { name: "keyring.open", status: "ok" },
        { name: "credentials.default", status: "error" },
        { name: "credentials.personal", status: "ok" },
        { name: "refresh.Personal.parent@example.com", status: "ok" },
      ],
    });
    const mixedCaseSource = makeDoctorSource(root, () => doctorBody, {
      client: "Personal",
    });

    const healthy = await mixedCaseSource.checkHealth({
      signal: new AbortController().signal,
    });
    expect(healthy.ok).toBe(true);

    doctorBody = JSON.stringify({
      status: "ok",
      checks: [
        { name: "keyring.open", status: "ok" },
        { name: "credentials.personal", status: "ok" },
        { name: "refresh.Personal.parent@example.com", status: "error" },
      ],
    });
    await expectCredentialFailure(
      mixedCaseSource,
      "mixed-case failing target refresh under status ok",
    );

    doctorBody = JSON.stringify({
      status: "error",
      checks: [
        { name: "keyring.open", status: "ok" },
        { name: "credentials.other", status: "error" },
        { name: "credentials.default", status: "ok" },
        { name: "refresh.default.parent@example.com", status: "ok" },
      ],
    });
    const defaultClientSource = makeDoctorSource(root, () => doctorBody);
    const defaultHealthy = await defaultClientSource.checkHealth({
      signal: new AbortController().signal,
    });
    expect(defaultHealthy.ok).toBe(true);
  });

  test("scopes Gmail window search query to compass@compass.email and deduplicated directSchoolDomains including buildMailSource forwarding", async () => {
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

    const config = mustParse(
      readMailConfig({
        provider: {
          kind: "gog",
          account: "parent@example.com",
          client: "personal",
        },
        compassSchoolIds: ["example-school-id"],
        directSchoolDomains: ["school-c.example"],
      }),
    );
    const viaFactory = buildMailSource({
      config,
      environment: { HOME: root, PATH: join(root, "bin") },
      clock: () => 1_767_830_400_000,
      programs,
      gogExecutable,
    });
    expect(
      (
        await viaFactory.readWindow({
          window,
          signal: new AbortController().signal,
        })
      ).ok,
    ).toBe(true);
    expect(queries[2]).toBe(
      "(from:compass@compass.email OR from:school-c.example) after:1767139200 before:1767916800",
    );
  });
});
