import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import type { buildCli } from "../../src/commands.ts";
import type {
  MailAttachmentTarget,
  MailMessage,
} from "../../src/mail-attachment.ts";
import {
  EpochMs,
  MailMessageId,
  SourceMessageId,
} from "../../src/mail-config.ts";

export function mustParseMailValue<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: string },
): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

export function writeMailConfigOnly(root: string, mailJson: unknown): string {
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  const mailPath = join(configDir, "mail.json");
  writeFileSync(mailPath, JSON.stringify(mailJson, null, 2), { mode: 0o600 });
  chmodSync(mailPath, 0o600);
  chmodSync(configDir, 0o700);
  return configDir;
}

export async function runMailEnvelope(
  cli: ReturnType<typeof buildCli>,
  argv: readonly string[],
) {
  const ran = await runInProcess(cli.contract, cli.setup)(argv);
  if (ran.kind !== "envelope") {
    throw new Error(`Expected envelope result, got ${ran.kind}.`);
  }
  return { exitCode: ran.exitCode, result: ran.envelope.result };
}

export function collectAllArchiveText(dir: string): string {
  const chunks: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        chunks.push(readFileSync(fullPath, "utf8"));
      }
    }
  };
  walk(dir);
  return chunks.join("\n");
}

export const unusedMailPortalProbe = () =>
  Promise.resolve({ kind: "unavailable", reason: "unused" } as const);

export const defaultMailExportConfig = {
  provider: {
    kind: "gog",
    account: "parent@example.com",
  },
  compassSchoolIds: ["school-a.vic.edu.au"],
  directSchoolDomains: ["school-a.vic.edu.au"],
  ownAddresses: ["parent@example.com"],
};

export function makeMailAttachmentTarget(
  sourceMessageId: string,
  partId: string,
  sizeBytes: number,
): MailAttachmentTarget {
  return {
    sourceMessageId: mustParseMailValue(SourceMessageId.parse(sourceMessageId)),
    key: { kind: "mime", partId },
    payload: { kind: "remote", attachmentId: `att-${partId}` },
    filename: `doc-${partId}.pdf`,
    contentType: "application/pdf",
    sizeBytes,
  };
}

export function makeHealthyMailMessage(
  overrides?: Partial<MailMessage>,
): MailMessage {
  return {
    originKind: "gog",
    sourceMessageId: mustParseMailValue(SourceMessageId.parse("gmail-100")),
    mailMessageId: mustParseMailValue(
      MailMessageId.parse("<msg-100@me1-mail01.in.jdlf.com.au>"),
    ),
    internalDateMs: mustParseMailValue(
      EpochMs.parse(Date.parse("2025-12-10T09:00:00.000Z")),
    ),
    occurred: "2025-12-10T09:00:00.000Z",
    from: "Staff <compass@compass.email>",
    subject: "Term 4 Assembly",
    bodyText:
      "Assembly starts at 9am. Ref: https://example-vic.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=SECRET_EXPORT_TOK_123&userId=42",
    bodyHtml: "",
    headers: [
      {
        name: "Authentication-Results",
        value: "mx.google.com; dkim=pass header.d=compass.email",
      },
      { name: "X-CompassSchoolId", value: "school-a.vic.edu.au" },
    ],
    labels: ["INBOX"],
    attachments: [makeMailAttachmentTarget("gmail-100", "2", 32)],
    ...overrides,
  };
}
