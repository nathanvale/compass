import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ExportWindow,
  StoreEpoch,
  buildFeedExportBatch,
  parseExportSubject,
  parseSourceLocator,
} from "../src/feed-export.ts";

const validPartyKey = `pk1_${"a".repeat(64)}`;
const feedExportSourcePath = join(import.meta.dir, "../src/feed-export.ts");

function checkFeedExportPurity(source: string): readonly string[] {
  const findings: string[] = [];
  if (
    /from\s+["']node:[^"']+["']/.test(source) ||
    /import\s+["']node:[^"']+["']/.test(source)
  ) {
    findings.push("Found forbidden node:* import.");
  }
  if (/\bprocess\.env\b/.test(source)) {
    findings.push("Found forbidden process.env access.");
  }
  return findings;
}

describe("feed export pure rules and import purity", () => {
  test("branded ExportWindow, StoreEpoch, and subject parsing", () => {
    expect(
      ExportWindow.parse({
        since: "2026-12-10",
        until: "2026-12-15T00:00:00Z",
      }).ok,
    ).toBe(false);
    expect(
      ExportWindow.parse({
        since: "2026-12-10T00:00:00Z",
        until: "2026-12-15T00:00:00Z",
        lookbackDays: 0,
      }).ok,
    ).toBe(true);
    expect(
      ExportWindow.parse({
        since: "2026-12-10T00:00:00Z",
        until: "2026-12-15T00:00:00Z",
        lookbackDays: 30,
      }).ok,
    ).toBe(true);
    expect(
      ExportWindow.parse({
        since: "2026-12-10T00:00:00Z",
        until: "2026-12-15T00:00:00Z",
        lookbackDays: -1,
      }).ok,
    ).toBe(false);
    expect(
      ExportWindow.parse({
        since: "2026-12-10T00:00:00Z",
        until: "2026-12-15T00:00:00Z",
        lookbackDays: 31,
      }).ok,
    ).toBe(false);

    expect(StoreEpoch.parse(0).ok).toBe(true);
    expect(StoreEpoch.parse(5).ok).toBe(true);
    expect(StoreEpoch.parse(-1).ok).toBe(false);

    const window = ExportWindow.parse({
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-15T00:00:00Z",
    });
    expect(window.ok).toBe(true);
    if (window.ok) {
      expect(window.value.lookbackDays.value).toBe(7);
      expect(window.value.effectiveSince.value).toBe(
        "2026-12-03T00:00:00.000Z",
      );
    }
    expect(
      ExportWindow.parse({
        since: "2026-12-15T00:00:00Z",
        until: "2026-12-10T00:00:00Z",
      }).ok,
    ).toBe(false);

    expect(parseExportSubject({ record: "child-1" }).ok).toBe(true);
    expect(parseExportSubject({ record: "alice@example.com" }).ok).toBe(false);
    expect(parseExportSubject({ record: "+61400111222" }).ok).toBe(false);
    expect(parseExportSubject({ party: validPartyKey }).ok).toBe(true);
    expect(
      parseExportSubject({ record: "child-1", party: validPartyKey }).ok,
    ).toBe(false);
    expect(parseExportSubject({}).ok).toBe(false);
  });

  test("opaqueCode locators round-trip, handle version-unknown, and reject malformed or legacy locators", () => {
    const windowCheck = ExportWindow.parse({
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
      lookbackDays: 0,
    });
    const subjectCheck = parseExportSubject({ record: "school-child-1" });
    expect(windowCheck.ok).toBe(true);
    expect(subjectCheck.ok).toBe(true);
    if (!windowCheck.ok || !subjectCheck.ok) return;

    const built = buildFeedExportBatch({
      items: [
        {
          feedItemId: 1234567890,
          locator: "compass:v1:feed:1234567890",
          title: "Numeric ID safety",
          bodyText: "Body",
          bodyHtml: "<p>Body</p>",
          occurred: "2026-12-10T09:00:00Z",
          authorName: "School",
          priority: "normal",
          readState: "unread",
          tags: [],
          attachments: [
            {
              attachmentId: 9876543210,
              locator: "compass:v1:attachment:9876543210",
              name: "form.pdf",
              path: "/Services/FileDownload/FileRequestHandler?file=9876543210",
              kind: "document",
            },
          ],
        },
      ],
      window: windowCheck.value,
      subject: subjectCheck.value,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const feedLocator = built.value.items[0]?.locator ?? "";
    const attachmentLocator = built.value.items[1]?.locator ?? "";
    expect(feedLocator.startsWith("compass:feed/v1.b")).toBe(true);
    expect(attachmentLocator.startsWith("compass:attachment/v1.b")).toBe(true);
    expect(feedLocator).not.toContain("1234567890");

    const decodedFeed = parseSourceLocator(feedLocator);
    expect(decodedFeed.kind).toBe("feed");
    if (decodedFeed.kind === "feed") {
      expect(decodedFeed.feedItemId.value).toBe(1234567890);
    }

    const decodedAttachment = parseSourceLocator(attachmentLocator);
    expect(decodedAttachment.kind).toBe("attachment");
    if (decodedAttachment.kind === "attachment") {
      expect(decodedAttachment.attachmentId.value).toBe(9876543210);
    }

    expect(parseSourceLocator("compass:feed/v2.ba").kind).toBe(
      "version-unknown",
    );
    expect(parseSourceLocator("compass:v1:feed:101").kind).toBe("invalid");
    expect(parseSourceLocator("compass:feed/v1.bad!").kind).toBe("invalid");
  });

  test("src/feed-export.ts has zero node:* imports and zero process.env reads (with planted negative controls)", () => {
    const source = readFileSync(feedExportSourcePath, "utf8");
    expect(checkFeedExportPurity(source)).toEqual([]);
    expect(
      checkFeedExportPurity('import { readFileSync } from "node:fs";'),
    ).toEqual(["Found forbidden node:* import."]);
    expect(checkFeedExportPurity("const home = process.env.HOME;")).toEqual([
      "Found forbidden process.env access.",
    ]);
  });
});
