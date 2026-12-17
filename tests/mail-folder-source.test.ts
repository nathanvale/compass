import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EpochMs } from "../src/mail-config.ts";
import { buildFolderMailSource } from "../src/mail-folder-source.ts";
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

const effectiveSinceMs = 1_765_872_000_000;
const untilMs = 1_765_958_400_000;

function makePlainEml(subject: string, messageId: string, ms: number): string {
  return [
    "From: Compass <compass@compass.email>",
    "To: parent@example.com",
    `Subject: ${subject}`,
    `Date: ${new Date(ms).toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    `Plain body for ${subject}.`,
    "",
  ].join("\r\n");
}

describe("buildFolderMailSource edge cases", () => {
  test("tags originKind eml-folder and labels [], rejects missing folder, and isolates symlink .eml", async () => {
    const root = createTempFolder("compass-30-eml-edge-");
    const missingHealth = await buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: join(root, "does-not-exist"),
        dkimPolicy: "if-present",
      },
    }).checkHealth({ signal: new AbortController().signal });
    expect(missingHealth.ok).toBe(false);
    if (!missingHealth.ok) {
      expect(missingHealth.causeCode).toBe(
        "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
      );
    }

    const folder = join(root, "eml-symlink");
    mkdirSync(folder, { recursive: true });
    const outside = join(root, "outside.eml");
    writeFileSync(
      outside,
      makePlainEml("Symlinked", "<sym@compass.email>", effectiveSinceMs),
    );
    symlinkSync(outside, join(folder, "link.eml"));
    writeFileSync(
      join(folder, "real.eml"),
      makePlainEml("Real message", "<real@compass.email>", effectiveSinceMs),
    );

    const result = await buildFolderMailSource({
      provider: {
        kind: "eml-folder",
        folderPath: folder,
        dkimPolicy: "if-present",
      },
    }).readWindow({
      window: {
        effectiveSinceMs: mustParse(EpochMs.parse(effectiveSinceMs)),
        untilMs: mustParse(EpochMs.parse(untilMs)),
      },
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.originKind).toBe("eml-folder");
    expect(result.messages[0]?.labels).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.sourceMessageId.value).toBe("eml:link.eml");
  });
});
