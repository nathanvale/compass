import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ParsedPath,
  ProgramRequest,
  ProgramResult,
  ProgramsCapability,
} from "agent-cli-kernel";
import { contractFor } from "agent-cli-kernel";
import { commands } from "../src/commands.ts";
import { ByteLimit, EpochMs, MailAddress } from "../src/mail-config.ts";
import { buildFolderMailSource } from "../src/mail-folder-source.ts";
import { buildProgramMailSource } from "../src/mail-program-source.ts";
import type { MailSource } from "../src/mail-source.ts";
import {
  buildEmlFixture,
  buildGogFullMessageFixture,
  effectiveSinceMs,
  pdfBytes,
  untilMs,
} from "./support/mail-fixtures.ts";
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
const pdfSha256 = createHash("sha256").update(pdfBytes).digest("hex");

function makeFakeGogExecutable(pathText: string): ParsedPath {
  return boundaryContract.boundary.path(pathText);
}

function createProgramContractHarness(root: string): {
  readonly source: MailSource;
  readonly getMaxInFlight: () => number;
} {
  let inFlight = 0;
  let maxInFlight = 0;
  const fixtures = [
    {
      id: "msg_before",
      internalDateMs: effectiveSinceMs - 1,
      dateHeader: new Date(effectiveSinceMs - 1).toUTCString(),
      subject: "Before window",
      messageId: "<before@compass.email>",
      includeAttachments: false,
    },
    {
      id: "msg_start",
      internalDateMs: effectiveSinceMs,
      dateHeader: "Mon, 01 Jan 2024 00:00:00 +0000",
      subject: "At start boundary",
      messageId: "<start@compass.email>",
      includeAttachments: true,
    },
    {
      id: "msg_end_minus_1",
      internalDateMs: untilMs - 1,
      dateHeader: new Date(untilMs - 1).toUTCString(),
      subject: "Just before end",
      messageId: "<endminus1@compass.email>",
      includeAttachments: false,
    },
    {
      id: "msg_at_end",
      internalDateMs: untilMs,
      dateHeader: new Date(untilMs).toUTCString(),
      subject: "At exclusive end",
      messageId: "<atend@compass.email>",
      includeAttachments: false,
    },
  ];
  const byId = new Map(
    fixtures.map((f) => [f.id, buildGogFullMessageFixture(f)]),
  );
  const ok = (stdout: string): ProgramResult => ({
    stdout,
    stderr: "",
    exitCode: 0,
    terminationConfirmed: true,
    outputTruncated: false,
  });

  const programs: ProgramsCapability = {
    inspect: async (request: ProgramRequest): Promise<ProgramResult> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await Promise.resolve();
      try {
        if (request.args.includes("auth.doctor"))
          return ok(JSON.stringify({ status: "ok", checks: [] }));
        if (request.args.includes("gmail.messages.search")) {
          return ok(
            JSON.stringify({
              count: byId.size,
              has_more: false,
              nextPageToken: "",
              messages: [...byId.keys()].map((id) => ({
                id,
                threadId: `thr_${id}`,
              })),
            }),
          );
        }
        if (request.args.includes("gmail.get")) {
          const id = request.args[request.args.indexOf("get") + 1] ?? "";
          return ok(JSON.stringify(byId.get(id)));
        }
        if (request.args.includes("gmail.attachment")) {
          const outPath = request.args[request.args.indexOf("--out") + 1] ?? "";
          writeFileSync(outPath, pdfBytes);
          return ok(
            JSON.stringify({
              bytes: pdfBytes.length,
              cached: false,
              path: outPath,
            }),
          );
        }
        return {
          stdout: "",
          stderr: "unexpected command",
          exitCode: 2,
          terminationConfirmed: true,
          outputTruncated: false,
        };
      } finally {
        inFlight -= 1;
      }
    },
    supplied: () => Promise.reject(new Error("unused")),
    domain: (recorded) => ({
      effect: recorded.effect,
      start: () => Promise.reject(new Error("unused")),
    }),
  };

  return {
    source: buildProgramMailSource({
      provider: {
        kind: "gog",
        account: mustParse(MailAddress.parse("parent@example.com")),
        dkimPolicy: "require-gmail-topmost",
      },
      environment: { HOME: root, PATH: join(root, "bin") },
      programs,
      gogExecutable: makeFakeGogExecutable(join(root, "bin", "gog")),
    }),
    getMaxInFlight: () => maxInFlight,
  };
}

function createFolderContractHarness(root: string): {
  readonly source: MailSource;
  readonly getMaxInFlight: () => number;
} {
  const folder = join(root, "eml");
  mkdirSync(folder, { recursive: true });
  const entries = [
    [
      "01-before.eml",
      effectiveSinceMs - 1_000,
      "Before window",
      "<before@compass.email>",
      false,
    ],
    [
      "02-start.eml",
      effectiveSinceMs,
      "At start boundary",
      "<start@compass.email>",
      true,
    ],
    [
      "03-end-minus.eml",
      untilMs - 1_000,
      "Just before end",
      "<endminus1@compass.email>",
      false,
    ],
    [
      "04-at-end.eml",
      untilMs,
      "At exclusive end",
      "<atend@compass.email>",
      false,
    ],
  ] as const;
  for (const [name, ms, subject, messageId, includeAttachments] of entries) {
    writeFileSync(
      join(folder, name),
      buildEmlFixture({
        messageId,
        dateHeader: new Date(ms).toUTCString(),
        subject,
        from: "Compass <compass@compass.email>",
        boundary: `b_${name}`,
        includeAttachments,
      }),
    );
  }
  return {
    source: buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: folder,
        dkimPolicy: "if-present",
      },
    }),
    getMaxInFlight: () => 1,
  };
}

const adapters = [
  {
    label: "buildProgramMailSource (gog)",
    create: createProgramContractHarness,
  },
  {
    label: "buildFolderMailSource (eml-folder)",
    create: createFolderContractHarness,
  },
] as const;

describe("shared MailSource contract suite", () => {
  for (const adapter of adapters) {
    test(`${adapter.label}: checkHealth, boundary filtering, occurred from internalDate, RFC 2183 MIME, downloadAttachment, sequential hydration, and cooperative abort`, async () => {
      const root = createTempFolder("compass-30-contract-");
      const { source, getMaxInFlight } = adapter.create(root);

      const health = await source.checkHealth({
        signal: new AbortController().signal,
      });
      expect(health.ok).toBe(true);

      const windowResult = await source.readWindow({
        window: {
          effectiveSinceMs: mustParse(EpochMs.parse(effectiveSinceMs)),
          untilMs: mustParse(EpochMs.parse(untilMs)),
        },
        signal: new AbortController().signal,
      });
      expect(windowResult.ok).toBe(true);
      if (!windowResult.ok) return;

      expect(getMaxInFlight()).toBe(1);
      expect(windowResult.messages.map((m) => m.subject)).toEqual([
        "At start boundary",
        "Just before end",
      ]);

      const startMessage = windowResult.messages[0];
      expect(startMessage).toBeDefined();
      if (startMessage === undefined) return;

      expect(startMessage.occurred).toBe(
        new Date(effectiveSinceMs).toISOString(),
      );
      expect(startMessage.headers.length).toBeGreaterThanOrEqual(4);
      expect(startMessage.bodyText).toBe("Plain body for At start boundary.");

      expect(
        startMessage.attachments.map((a) => ({
          partId: a.key.kind === "mime" ? a.key.partId : "",
          filename: a.filename,
        })),
      ).toEqual([
        { partId: "3", filename: "photo.png" },
        { partId: "4", filename: "permission.pdf" },
        { partId: "5", filename: "unnamed-disp.pdf" },
      ]);

      const pdfTarget = startMessage.attachments.find(
        (a) => a.filename === "permission.pdf",
      );
      expect(pdfTarget).toBeDefined();
      if (pdfTarget === undefined) return;

      const tooSmall = await source.downloadAttachment({
        target: pdfTarget,
        outputPath: join(root, "too-small.pdf"),
        maxBytes: mustParse(ByteLimit.parse(4)),
        signal: new AbortController().signal,
      });
      expect(tooSmall.ok).toBe(false);

      const outPath = join(root, "downloaded.pdf");
      const downloaded = await source.downloadAttachment({
        target: pdfTarget,
        outputPath: outPath,
        maxBytes: mustParse(ByteLimit.parse(1024)),
        signal: new AbortController().signal,
      });
      expect(downloaded.ok).toBe(true);
      if (!downloaded.ok) return;
      expect(downloaded.bytes).toBe(pdfBytes.length);
      expect(downloaded.fingerprint.value).toBe(pdfSha256);
      expect(readFileSync(outPath)).toEqual(pdfBytes);

      const aborted = new AbortController();
      aborted.abort();
      const abortedRead = await source.readWindow({
        window: {
          effectiveSinceMs: mustParse(EpochMs.parse(effectiveSinceMs)),
          untilMs: mustParse(EpochMs.parse(untilMs)),
        },
        signal: aborted.signal,
      });
      expect(abortedRead.ok).toBe(false);
      if (!abortedRead.ok) {
        expect(abortedRead.causeCode).toBe(
          "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
        );
      }
    });
  }
});
