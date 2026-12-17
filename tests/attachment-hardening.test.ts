import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { attachmentAdapter } from "../src/portal/attachment-adapter.ts";
import { readAttachmentState } from "../src/portal/attachment-path.ts";
import {
  AttachmentId,
  DownloadPath,
  PortalOrigin,
  RedactedSession,
} from "../src/portal/rules.ts";
import { exampleOrigin, syntheticCookie } from "./support/session-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const tempFolders: string[] = [];

afterEach(() => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
});

describe("attachment catch hardening", () => {
  test("returns false on prototype ERR_INVALID_ARG_VALUE in readAttachmentState", () => {
    const root = testFolder("compass-catch-state-");
    tempFolders.push(root);
    expect(readAttachmentState(join(root, "bad\0path"))).toBe(false);
  });

  test("classifies stream TimeoutError as Attachment download timed out", async () => {
    const root = testFolder("compass-catch-timeout-");
    tempFolders.push(root);
    const origin = PortalOrigin.parse(exampleOrigin);
    const session = RedactedSession.parse(syntheticCookie);
    const downloadPath = DownloadPath.parse(
      "/Services/FileDownload/FileRequestHandler?file=901",
    );
    const id = AttachmentId.parse(901);
    if (!origin.ok || !session.ok || !downloadPath.ok || !id.ok) {
      throw new Error("Fixture parse failed.");
    }
    const streamTimeoutFetch = (): Promise<Response> =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return Promise.reject(
                new DOMException("stream idle timeout", "TimeoutError"),
              );
            },
          }),
          { status: 200 },
        ),
      );
    const outcome = await attachmentAdapter({
      fetchFn: streamTimeoutFetch,
      timeoutMilliseconds: 5_000,
    }).download({
      origin: origin.value,
      session: session.value,
      downloadPath: downloadPath.value,
      outputFolder: join(root, "out"),
      attachmentId: id.value,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({
      kind: "unavailable",
      reason: "Attachment download timed out.",
    });
  });
});
