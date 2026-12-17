import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  changing,
  command,
  contractFor,
  runInProcess,
  station,
} from "agent-cli-kernel";
import { stateAddon } from "agent-cli-kernel/addons/state";
import { checkBatch } from "agent-wiki-core/ingestion";
import { buildCli } from "../src/commands.ts";
import { feedIngestionDeclarations } from "../src/feed/rules.ts";
import type { MailSource } from "../src/mail/attachment.ts";
import {
  ContentFingerprint,
  MailMessageId,
  SourceMessageId,
} from "../src/mail/rules.ts";
import {
  noActionRecord,
  noActionRequest,
  portalRefusalMap,
  portalRuleWords,
} from "../src/portal/refusal/rules.ts";
import {
  defaultMailExportConfig,
  makeHealthyMailMessage,
  makeMailAttachmentTarget,
  mustParseMailValue,
  runMailEnvelope,
  unusedMailPortalProbe,
  writeMailConfigOnly,
} from "./support/mail-export-fixture.ts";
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

describe("compass mail export failure modes and Carried P1-2 state proofs", () => {
  test("pre-blob systemic credential failure returns DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED with 0 dead-letter and 0 batch writes", async () => {
    const root = createTempFolder("compass-32-preblob-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: false,
          causeCode: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
          reason: "OAuth token expired.",
        }),
      downloadAttachment: () => Promise.reject(new Error("unused")),
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED");
    expect(existsSync(join(outDir, "dead-letter.json"))).toBe(false);
    expect(existsSync(batchOut)).toBe(false);
  });

  test("Carried P1-2: mid-run systemic failure after >= 1 WORM CAS blob returns DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT (partially-completed) with --batch-out unwritten", async () => {
    const root = createTempFolder("compass-32-partial-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "batch.json");
    const payloadA = Buffer.from("%PDF-1.7\nFirst blob\n");
    const shaA = createHash("sha256").update(payloadA).digest("hex");
    let callIndex = 0;

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            makeHealthyMailMessage({
              sourceMessageId: mustParseMailValue(
                SourceMessageId.parse("gmail-p1"),
              ),
              mailMessageId: mustParseMailValue(
                MailMessageId.parse("<p1@me1-mail01.in.jdlf.com.au>"),
              ),
              attachments: [
                makeMailAttachmentTarget("gmail-p1", "2", payloadA.byteLength),
                makeMailAttachmentTarget("gmail-p1", "3", 64),
              ],
            }),
          ],
          failures: [],
        }),
      downloadAttachment: ({ outputPath }) => {
        callIndex += 1;
        if (callIndex === 1) {
          writeFileSync(outputPath, payloadA, { mode: 0o600 });
          return Promise.resolve({
            ok: true,
            outputPath,
            bytes: payloadA.byteLength,
            fingerprint: mustParseMailValue(ContentFingerprint.parse(shaA)),
          });
        }
        return Promise.resolve({
          ok: false,
          causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
          reason: "Mid-run rate limit on attachment 2.",
          failureKind: "systemic",
        });
      },
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const res = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--record",
      "school-compass",
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(res.exitCode, JSON.stringify(res.result)).toBe(3);
    expect(res.result.causeCode).toBe("DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT");
    expect(res.result.transactionState).toBe("partially-completed");
    expect(res.result.effects.completed).toEqual(["archive.blob.write"]);
    expect(res.result.effects.remaining).toEqual([
      "archive.commit",
      "batch.write",
    ]);
    expect(res.result.effects.uncertain).toEqual([]);
    expect(existsSync(batchOut)).toBe(false);
    expect(existsSync(join(outDir, "blobs", "sha256", shaA))).toBe(true);
  });

  test("Carried P1-2 negative control: agent-cli-kernel rejects transactionState unknown when uncertain is empty", async () => {
    const root = createTempFolder("compass-32-p1-2-neg-");
    const state = stateAddon({
      root: join(root, "state"),
      report: "probe.pending",
    });
    const probePendingStep = {
      kind: "command",
      command: "probe.pending",
      args: [],
    } as const;
    const pendingCmd = changing({
      identity: "probe.work",
      route: ["work"],
      summary: "Synthetic probe command.",
      input: noActionRequest,
      capabilities: {},
      effectClass: "repository-local",
      effects: ["archive.blob.write", "batch.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_COMPASS_HELD",
      unresolvedCaseCause: "DOMAIN_COMPASS_UNRESOLVED",
      stations: [
        station(portalRefusalMap, {
          ...portalRuleWords,
          commandIdentity: "probe.work",
          causeCode: "SUCCESS_COMPLETED",
          trigger: "done",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "probe.work:done",
        }),
        station(portalRefusalMap, {
          ...portalRuleWords,
          commandIdentity: "probe.work",
          causeCode: "DOMAIN_COMPASS_HELD",
          trigger: "held",
          repairAction: "wait",
          guidance: {
            handoff: {
              owner: "human",
              reason: "held",
              inspect: [probePendingStep],
            },
          },
          independentObservable: "probe.work:held",
        }),
        station(portalRefusalMap, {
          ...portalRuleWords,
          commandIdentity: "probe.work",
          causeCode: "DOMAIN_COMPASS_UNRESOLVED",
          trigger: "unresolved",
          repairAction: "check",
          guidance: {
            handoff: {
              owner: "human",
              reason: "unresolved",
              inspect: [probePendingStep],
            },
          },
          independentObservable: "probe.work:unresolved",
        }),
        station(portalRefusalMap, {
          ...portalRuleWords,
          commandIdentity: "probe.work",
          causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          trigger: "wrong unknown row",
          repairAction: "check",
          guidance: {
            handoff: {
              owner: "human",
              reason: "wrong",
              inspect: [probePendingStep],
            },
          },
          independentObservable: "probe.work:wrong-unknown",
        }),
      ],
      run: async (_input, context) => {
        const tx = await state.transaction(
          context.state,
          {
            command: "probe.work",
            scope: { resources: [{ resource: "probe", path: root }] },
            facts: {},
          },
          async (transaction) => {
            await transaction.record(
              "archive.blob.write",
              () => Promise.resolve(true),
              () => Promise.resolve(true),
            );
          },
        );
        if (tx.kind !== "ran") throw new Error("expected ran");
        return context.result(
          {
            commandIdentity: "probe.work",
            causeCode: "DOMAIN_COMPASS_PARTIAL_DOWNLOAD",
          },
          {
            message: "Attempting to return unknown with empty uncertain.",
            data: null,
            transaction: tx.proof,
          },
        );
      },
    });
    const inspectCmd = command({
      identity: "probe.pending",
      route: ["pending"],
      summary: "List pending.",
      input: noActionRequest,
      capabilities: {},
      stations: [
        station(portalRefusalMap, {
          ...portalRuleWords,
          commandIdentity: "probe.pending",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "ok",
          repairAction: null,
          guidance: { next: { kind: "instruction", text: "Check pending." } },
          independentObservable: "probe.pending:ok",
        }),
      ],
      run: (_input, context) =>
        context.result(
          { commandIdentity: "probe.pending", causeCode: "SUCCESS_UNCHANGED" },
          { message: "ok", data: [], effects: noActionRecord },
        ),
    });

    const contract = contractFor({
      cli: "probe",
      commands: [pendingCmd, inspectCmd],
      causes: portalRefusalMap,
      state: state.descriptor,
      installedAddons: ["state"],
    });
    const ran = await runInProcess(contract, {
      emergencyRecord: state.emergencyRecord,
    })(["work", "--json"]);
    expect(ran.kind).toBe("envelope");
    if (ran.kind === "envelope") {
      expect(ran.envelope.result.causeCode).toBe("INTERNAL_RESULT_PARTIAL");
    }
  });

  test("accepts exact 50 MiB boundary pre-flight metadata and exports with --party while refusing read-only archive before blobs", async () => {
    const root = createTempFolder("compass-32-bounds-");
    const configDir = writeMailConfigOnly(root, defaultMailExportConfig);
    const outDir = join(root, "archive");
    const batchOut = join(root, "party-batch.json");
    const fiftyMiB = 50 * 1024 * 1024;
    const smallPayload = Buffer.from("%PDF-1.7\nboundary\n");
    const sha = createHash("sha256").update(smallPayload).digest("hex");
    const partyKey = `pk1_${"a".repeat(64)}`;

    const fakeSource: MailSource = {
      checkHealth: () =>
        Promise.resolve({ ok: true, providerKind: "gog", detail: "ok" }),
      readWindow: () =>
        Promise.resolve({
          ok: true,
          messages: [
            makeHealthyMailMessage({
              attachments: [
                makeMailAttachmentTarget("gmail-100", "2", fiftyMiB),
              ],
            }),
          ],
          failures: [],
        }),
      downloadAttachment: ({ outputPath }) => {
        writeFileSync(outputPath, smallPayload, { mode: 0o600 });
        return Promise.resolve({
          ok: true,
          outputPath,
          bytes: smallPayload.byteLength,
          fingerprint: mustParseMailValue(ContentFingerprint.parse(sha)),
        });
      },
    };

    const cli = buildCli({
      configFolder: { ok: true, value: configDir },
      stateFolder: { ok: true, value: join(root, "state") },
      probeSession: unusedMailPortalProbe,
      gogExecutable: null,
      mailSource: () => fakeSource,
    });

    const okRes = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--party",
      partyKey,
      "--out-dir",
      outDir,
      "--batch-out",
      batchOut,
      "--json",
    ]);
    expect(okRes.exitCode, JSON.stringify(okRes.result)).toBe(0);
    expect(okRes.result.data).toMatchObject({
      exportedCount: 2,
      deadLetterCount: 0,
    });
    const partyBatchJson: unknown = JSON.parse(readFileSync(batchOut, "utf8"));
    const checked = checkBatch(partyBatchJson, feedIngestionDeclarations);
    expect(checked.ok, JSON.stringify(checked)).toBe(true);

    const blockedOutDir = join(root, "blocked-archive");
    mkdirSync(blockedOutDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(blockedOutDir, ".staging"), "blocker", { mode: 0o600 });
    const failRes = await runMailEnvelope(cli, [
      "mail",
      "export",
      "--since",
      "2025-12-08T00:00:00Z",
      "--until",
      "2025-12-16T00:00:00Z",
      "--party",
      partyKey,
      "--out-dir",
      blockedOutDir,
      "--batch-out",
      join(root, "unwritten.json"),
      "--json",
    ]);
    expect(failRes.exitCode, JSON.stringify(failRes.result)).toBe(3);
    expect(failRes.result.causeCode).toBe("DOMAIN_COMPASS_STATE_UNAVAILABLE");
    expect(existsSync(join(root, "unwritten.json"))).toBe(false);
  });
});
