import { describe, expect, test } from "bun:test";
import {
  formatPortalRefusalText,
  portalRefusalRecord,
} from "../src/portal/refusal/rules.ts";
import {
  AlertId,
  AttachmentId,
  DownloadPath,
  FeedItemId,
  PortalOrigin,
  RedactedSession,
  readCredentialMap,
  readPortalConfig,
  redactedSessionText,
} from "../src/portal/rules.ts";

describe("opaque boundary types", () => {
  test("PortalOrigin accepts HTTPS origins and rejects HTTP, paths, credentials, and control characters", () => {
    const valid = PortalOrigin.parse("https://example-vic.compass.education");
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.value).toBe("https://example-vic.compass.education");
      expect(valid.value.toString()).toBe(
        "https://example-vic.compass.education",
      );
      expect(valid.value.toJSON()).toBe(
        "https://example-vic.compass.education",
      );
    }

    const withTrailingSlash = PortalOrigin.parse(
      "https://example-vic.compass.education/",
    );
    expect(withTrailingSlash.ok).toBe(true);
    if (withTrailingSlash.ok) {
      expect(withTrailingSlash.value.value).toBe(
        "https://example-vic.compass.education",
      );
    }

    for (const invalid of [
      "http://example-vic.compass.education",
      "http://127.0.0.1:8080",
      "https://example-vic.compass.education/login",
      "https://example-vic.compass.education/login/..",
      "https://example-vic.compass.education?",
      "https://example-vic.compass.education#",
      "https://example-vic.compass.education/?a=1",
      "https://example-vic.compass.education/#frag",
      "https://user:pass@example-vic.compass.education",
      "https://example-vic.compass.education\n",
      "",
      42,
    ]) {
      expect(PortalOrigin.parse(invalid).ok).toBe(false);
    }
  });

  test("DownloadPath accepts /Services/FileDownload/ relative paths and rejects traversal or external origins", () => {
    const valid = DownloadPath.parse(
      "/Services/FileDownload/FileRequestHandler?FileDownloadType=1",
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.value).toBe(
        "/Services/FileDownload/FileRequestHandler?FileDownloadType=1",
      );
      expect(valid.value.toString()).toBe(
        "/Services/FileDownload/FileRequestHandler?FileDownloadType=1",
      );
      expect(valid.value.toJSON()).toBe(
        "/Services/FileDownload/FileRequestHandler?FileDownloadType=1",
      );
    }

    for (const invalid of [
      "/Services/FileDownload/../secret",
      "/Services/FileDownload/a/../b",
      "/Services/FileDownload/a/..",
      "/Services/FileDownload/..#x",
      "/Services/FileDownload/%2e%2e/secret",
      "/Services/FileDownload/..%2fsecret",
      "/Services/FileDownload/",
      "https://example-vic.compass.education/Services/FileDownload/a",
      "//example-vic.compass.education/Services/FileDownload/a",
      "/Services/FileDownload/a\\b",
      "/other/path",
      123,
    ]) {
      expect(DownloadPath.parse(invalid).ok).toBe(false);
    }
  });

  test("FeedItemId, AttachmentId, and AlertId require positive safe integers and format SourceLocators", () => {
    const feedId = FeedItemId.parse(101);
    expect(feedId.ok).toBe(true);
    if (feedId.ok) {
      expect(feedId.value.value).toBe(101);
      expect(feedId.value.toSourceLocator()).toBe("compass:v1:feed:101");
    }

    const attachmentId = AttachmentId.parse("202");
    expect(attachmentId.ok).toBe(true);
    if (attachmentId.ok) {
      expect(attachmentId.value.value).toBe(202);
      expect(attachmentId.value.toSourceLocator()).toBe(
        "compass:v1:attachment:202",
      );
    }

    const alertId = AlertId.parse(303);
    expect(alertId.ok).toBe(true);
    if (alertId.ok) {
      expect(alertId.value.value).toBe(303);
    }

    for (const invalid of [0, -1, 1.5, "0", "-5", "abc", null]) {
      expect(FeedItemId.parse(invalid).ok).toBe(false);
      expect(AttachmentId.parse(invalid).ok).toBe(false);
      expect(AlertId.parse(invalid).ok).toBe(false);
    }
  });

  test("RedactedSession hides secret bytes across string, JSON, valueOf, and inspect", () => {
    const rawSecret = "ASP.NET_SessionId=super-secret-cookie-value-9911";
    const parsed = RedactedSession.parse(`  ${rawSecret}  `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const session = parsed.value;
    expect(session.reveal()).toBe(rawSecret);
    expect(session.toString()).toBe("[REDACTED]");
    expect(session.toJSON()).toBe("[REDACTED]");
    expect(session.valueOf()).toBe("[REDACTED]");
    expect(String(session)).toBe("[REDACTED]");
    expect(JSON.stringify({ session })).toBe('{"session":"[REDACTED]"}');
    expect(Bun.inspect(session)).toBe("[REDACTED]");
    expect(
      redactedSessionText(`Echoed ${rawSecret} in error`, session),
    ).not.toContain(rawSecret);

    expect(RedactedSession.parse("").ok).toBe(false);
    expect(RedactedSession.parse("a\nb").ok).toBe(false);
    expect(RedactedSession.parse(null).ok).toBe(false);
  });

  test("readPortalConfig and readCredentialMap validate structured JSON without type assertions", () => {
    const cookieOnly = readPortalConfig({
      kind: "browser-cookie-only",
      portalOrigin: "https://example-vic.compass.education",
    });
    expect(cookieOnly.ok).toBe(true);

    const onePassword = readPortalConfig({
      kind: "one-password",
      portalOrigin: "https://example-vic.compass.education",
      credentialLabel: "school-parent",
      refreshMode: "touch-id",
    });
    expect(onePassword.ok).toBe(true);

    expect(
      readPortalConfig({
        kind: "one-password",
        portalOrigin: "https://example-vic.compass.education",
        credentialLabel: "school-parent",
        refreshMode: "invalid-mode",
      }).ok,
    ).toBe(false);

    const credMap = readCredentialMap({
      "school-parent": "op://fixture-vault/fixture-item/cookie",
    });
    expect(credMap.ok).toBe(true);
    if (credMap.ok) {
      expect(credMap.value.get("school-parent")).toBe(
        "op://fixture-vault/fixture-item/cookie",
      );
    }
    for (const invalidEntry of [
      "synthetic-item-label-placeholder",
      "op://fixture-vault/fixture-item",
      "op://fixture-vault//cookie",
      "op://fixture-vault/fixture-item/section/cookie",
      "-op://fixture-vault/fixture-item/cookie",
      "op://fixture-vault/fixture-item/bad cookie",
      " op://fixture-vault/fixture-item/cookie",
      "op://fixture-vault/fixture-item/cookie\n",
      "",
    ]) {
      expect(readCredentialMap({ "school-parent": invalidEntry }).ok).toBe(
        false,
      );
    }
    expect(
      readCredentialMap({
        "school-parent": "op://fixture-vault/fixture-item/cookie",
        " school-parent ": "op://fixture-vault/fixture-item/other",
      }).ok,
    ).toBe(false);
    expect(readCredentialMap([]).ok).toBe(false);
  });

  test("formatPortalRefusalText appends Repair once and avoids double Repair prefixes", () => {
    expect(
      formatPortalRefusalText("Missing config.", "Create portal.json."),
    ).toBe("Missing config.\nRepair: Create portal.json.");
    expect(
      formatPortalRefusalText(
        "Missing config.\nRepair: Already included.",
        "Create portal.json.",
      ),
    ).toBe("Missing config.\nRepair: Already included.");
    expect(
      formatPortalRefusalText(
        "Missing config. Repair: Inline repair.",
        "Create portal.json.",
      ),
    ).toBe(
      "Missing config. Repair: Inline repair.\nRepair: Create portal.json.",
    );
    expect(
      portalRefusalRecord("Missing config.", "Repair: Create portal.json.")
        .message,
    ).toBe("Missing config.\nRepair: Create portal.json.");
  });
});
