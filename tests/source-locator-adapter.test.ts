import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sourceLocatorAdapter } from "../src/source-locator-adapter.ts";
import {
  feed101,
  makeAttachment,
  makeCompassLocator,
  parseFixtureOrigin,
  parseFixtureSession,
  rawBinaryPdfBytes,
} from "./support/feed-ingestion-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];
const lockedPaths: Array<{ readonly path: string; readonly mode: number }> = [];

afterEach(() => {
  while (lockedPaths.length > 0) {
    const entry = lockedPaths.pop();
    if (entry !== undefined) {
      try {
        chmodSync(entry.path, entry.mode);
      } catch {
        void 0;
      }
    }
  }
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

function createTempFolder(suffix: string): string {
  const folder = testFolder(`compass-15-${suffix}-`);
  tempFolders.push(folder);
  return folder;
}

function lockMode(path: string, mode: number, restoreMode: number): void {
  chmodSync(path, mode);
  lockedPaths.push({ path, mode: restoreMode });
}

describe("sourceLocatorAdapter edge cases", () => {
  test("distinguishes ENOENT from EACCES, symlink, size cap, invalid UTF-8, expired session, truncation, and abort", async () => {
    const root = createTempFolder("edge-cases");
    const outDir = join(root, "archive");
    const itemDir = join(outDir, "101");
    mkdirSync(itemDir, { recursive: true });
    writeFileSync(join(itemDir, "501-notice.pdf"), rawBinaryPdfBytes);

    const symlinkTarget = join(root, "outside.pdf");
    writeFileSync(symlinkTarget, "outside");
    symlinkSync(symlinkTarget, join(itemDir, "502-link.pdf"));

    const lockedFile = join(itemDir, "503-locked.pdf");
    writeFileSync(lockedFile, "secret-locked");
    lockMode(lockedFile, 0o000, 0o600);

    const lockedItemDir = join(outDir, "102");
    mkdirSync(lockedItemDir, { recursive: true });
    writeFileSync(join(lockedItemDir, "504-hidden.pdf"), "hidden");
    lockMode(lockedItemDir, 0o000, 0o700);

    let portalCalls = 0;
    const expiredPortal = {
      requestJson: () => {
        portalCalls += 1;
        return Promise.resolve({ kind: "expired" as const });
      },
    };
    const origin = parseFixtureOrigin();
    const session = parseFixtureSession();
    const resolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: outDir,
    });
    const missingRootResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: join(root, "does-not-exist"),
    });
    const smallCapResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: outDir,
      maxArchivedBytes: 4,
    });
    const invalidUtf8PathResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: `${outDir}-\ud800`,
    });
    const abortedController = new AbortController();
    abortedController.abort(new Error("cancelled"));
    const abortedResolver = sourceLocatorAdapter({
      portal: expiredPortal,
      origin,
      session,
      outputFolder: outDir,
      signal: abortedController.signal,
    });
    const truncatedResolver = sourceLocatorAdapter({
      portal: {
        requestJson: () =>
          Promise.resolve({
            kind: "ok" as const,
            body: {
              d: {
                total: 20,
                data: [
                  {
                    id: 201,
                    title: "Other item",
                    itemContent: "<p>Other</p>",
                    createdTimestamp: "2026-12-10T09:00:00Z",
                    attachments: [],
                  },
                ],
              },
            },
          }),
      },
      origin,
      session,
      outputFolder: outDir,
      maxFeedPages: 1,
    });

    const loc502 = makeCompassLocator({
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: makeAttachment({ attachmentId: 502, name: "link.pdf" }),
    });
    const loc503 = makeCompassLocator({
      kind: "attachment",
      feedItemId: 101,
      occurred: feed101.occurred,
      attachment: makeAttachment({ attachmentId: 503, name: "locked.pdf" }),
    });
    const loc504 = makeCompassLocator({
      kind: "attachment",
      feedItemId: 102,
      occurred: feed101.occurred,
      attachment: makeAttachment({ attachmentId: 504, name: "hidden.pdf" }),
    });

    expect(await missingRootResolver("compass:attachment/v1.bguydc")).toEqual({
      status: "not-found",
    });
    expect(await resolver(loc502)).toEqual({ status: "unavailable" });
    expect(await resolver(loc503)).toEqual({ status: "unavailable" });
    expect(await resolver(loc504)).toEqual({ status: "unavailable" });
    expect(await smallCapResolver("compass:attachment/v1.bguydc")).toEqual({
      status: "unavailable",
    });
    expect(
      await invalidUtf8PathResolver("compass:attachment/v1.bguydc"),
    ).toEqual({ status: "unavailable" });
    expect(await abortedResolver("compass:attachment/v1.bguydc")).toEqual({
      status: "unavailable",
    });
    expect(await resolver("compass:v1:feed:101")).toEqual({
      status: "not-found",
    });
    expect(await resolver("compass:feed/v1.bad!")).toEqual({
      status: "not-found",
    });
    expect(portalCalls).toBe(0);

    expect(await resolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
    expect(portalCalls).toBe(1);
    expect(await abortedResolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
    expect(portalCalls).toBe(1);
    expect(await truncatedResolver("compass:feed/v1.bgeydc")).toEqual({
      status: "unavailable",
    });
  });
});
