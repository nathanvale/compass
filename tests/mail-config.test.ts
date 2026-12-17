import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ByteLimit,
  ContentFingerprint,
  EpochMs,
  MailAddress,
  MailMessageId,
  SchoolDomain,
  SchoolId,
  SourceMessageId,
  readMailConfig,
} from "../src/mail/rules.ts";
import { readConfigJson } from "../src/commands/portal-config.ts";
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

function writeMailJsonFixture(options: {
  readonly root: string;
  readonly payload: unknown;
  readonly dirMode?: number;
  readonly fileMode?: number;
}): string {
  const configDir = join(options.root, "config");
  mkdirSync(configDir, { recursive: true });
  const mailPath = join(configDir, "mail.json");
  writeFileSync(mailPath, JSON.stringify(options.payload, null, 2), {
    mode: options.fileMode ?? 0o600,
  });
  chmodSync(mailPath, options.fileMode ?? 0o600);
  chmodSync(configDir, options.dirMode ?? 0o700);
  return configDir;
}

const validGogPayload = {
  provider: {
    kind: "gog",
    account: "Parent@Example.COM",
    client: "compass-readonly",
  },
  compassSchoolIds: ["school-001"],
  directSchoolDomains: ["School.Example.EDU.AU"],
  excludeSenderAddresses: ["noreply@example.com"],
};

describe("mail.json config loading and guard conditions", () => {
  test("loads valid gog mail.json with defaults and zero portal.json present", () => {
    const root = createTempFolder("compass-30-mail-gog-");
    const configDir = writeMailJsonFixture({
      root,
      payload: validGogPayload,
    });

    const raw = readConfigJson(configDir, "mail.json");
    expect(raw.ok).toBe(true);
    if (!raw.ok) return;

    const parsed = readMailConfig(raw.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.provider.kind).toBe("gog");
    if (parsed.value.provider.kind !== "gog") return;
    expect(parsed.value.provider.account.value).toBe("parent@example.com");
    expect(parsed.value.provider.client).toBe("compass-readonly");
    expect(parsed.value.provider.dkimPolicy).toBe("require-gmail-topmost");
    expect(parsed.value.compassSchoolIds.map((id) => id.value)).toEqual([
      "school-001",
    ]);
    expect(parsed.value.directSchoolDomains.map((d) => d.value)).toEqual([
      "school.example.edu.au",
    ]);
    expect(parsed.value.ownAddresses.map((addr) => addr.value)).toEqual([
      "parent@example.com",
    ]);
    expect(
      parsed.value.excludeSenderAddresses.map((addr) => addr.value),
    ).toEqual(["noreply@example.com"]);
  });

  test("loads valid eml-folder mail.json with if-present dkimPolicy and empty ownAddresses defaults", () => {
    const root = createTempFolder("compass-30-mail-eml-");
    const emlFolder = join(root, "inbox-eml");
    mkdirSync(emlFolder, { recursive: true });
    const configDir = writeMailJsonFixture({
      root,
      payload: {
        provider: {
          kind: "eml-folder",
          folderPath: emlFolder,
        },
        compassSchoolIds: ["school-001", "school-002"],
      },
    });

    const raw = readConfigJson(configDir, "mail.json");
    expect(raw.ok).toBe(true);
    if (!raw.ok) return;

    const parsed = readMailConfig(raw.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.provider.kind).toBe("eml-folder");
    if (parsed.value.provider.kind !== "eml-folder") return;
    expect(parsed.value.provider.folderPath).toBe(emlFolder);
    expect(parsed.value.provider.dkimPolicy).toBe("if-present");
    expect(parsed.value.ownAddresses).toEqual([]);
    expect(parsed.value.directSchoolDomains).toEqual([]);
    expect(parsed.value.excludeSenderAddresses).toEqual([]);
  });

  test("guard-condition-alone: refuses 0644 mail.json inside valid 0700 folder", () => {
    const root = createTempFolder("compass-30-mail-mode-");
    const configDir = writeMailJsonFixture({
      root,
      payload: validGogPayload,
      dirMode: 0o700,
      fileMode: 0o644,
    });

    const raw = readConfigJson(configDir, "mail.json");
    expect(raw.ok).toBe(false);
    if (raw.ok) return;
    expect(raw.reason).toContain("0600");
  });

  test("guard-condition-alone: refuses 0755 config folder with valid 0600 mail.json", () => {
    const root = createTempFolder("compass-30-mail-dirmode-");
    const configDir = writeMailJsonFixture({
      root,
      payload: validGogPayload,
      dirMode: 0o755,
      fileMode: 0o600,
    });

    const raw = readConfigJson(configDir, "mail.json");
    expect(raw.ok).toBe(false);
    if (raw.ok) return;
    expect(raw.reason).toContain("0700");
  });

  test("guard-condition-alone: refuses symlink mail.json", () => {
    const root = createTempFolder("compass-30-mail-symlink-");
    const targetPath = join(root, "real-mail.json");
    writeFileSync(targetPath, JSON.stringify(validGogPayload), { mode: 0o600 });
    chmodSync(targetPath, 0o600);
    const configDir = join(root, "config");
    mkdirSync(configDir, { recursive: true });
    symlinkSync(targetPath, join(configDir, "mail.json"));
    chmodSync(configDir, 0o700);

    const raw = readConfigJson(configDir, "mail.json");
    expect(raw.ok).toBe(false);
    if (raw.ok) return;
    expect(raw.reason).toContain("mail.json");
  });

  test("guard-condition-alone: refuses unknown top-level key and unknown provider key", () => {
    const withExtraTop = readMailConfig({
      ...validGogPayload,
      unexpectedSecret: "leaked",
    });
    expect(withExtraTop.ok).toBe(false);
    if (!withExtraTop.ok) {
      expect(withExtraTop.reason).toContain("unexpectedSecret");
    }

    const withExtraProvider = readMailConfig({
      ...validGogPayload,
      provider: {
        ...validGogPayload.provider,
        password: "nope",
      },
    });
    expect(withExtraProvider.ok).toBe(false);
    if (!withExtraProvider.ok) {
      expect(withExtraProvider.reason).toContain("password");
    }
  });

  test("guard-condition-alone: refuses empty compassSchoolIds", () => {
    const emptySchools = readMailConfig({
      ...validGogPayload,
      compassSchoolIds: [],
    });
    expect(emptySchools.ok).toBe(false);
    if (emptySchools.ok) return;
    expect(emptySchools.reason).toContain("compassSchoolIds");
  });

  test("guard-condition-alone: refuses dash-prefixed account and dash-prefixed client", () => {
    const dashAccount = readMailConfig({
      ...validGogPayload,
      provider: {
        ...validGogPayload.provider,
        account: "-flag@example.com",
      },
    });
    expect(dashAccount.ok).toBe(false);
    if (!dashAccount.ok) expect(dashAccount.reason).toContain('"-"');

    const dashClient = readMailConfig({
      ...validGogPayload,
      provider: {
        ...validGogPayload.provider,
        client: "--inject",
      },
    });
    expect(dashClient.ok).toBe(false);
    if (!dashClient.ok) expect(dashClient.reason).toContain('"-"');
  });
});

describe("branded Mail config value classes (property-style class coverage)", () => {
  test("rejects control characters, whitespace, and dash prefixes across identifier classes", () => {
    const badStrings = [
      "",
      "   ",
      "-leading-dash",
      "--double-dash",
      "has space",
      "has\ttab",
      "has\nnewline",
      "null\u0000byte",
    ];
    for (const candidate of badStrings) {
      expect(SchoolId.parse(candidate).ok, `SchoolId(${candidate})`).toBe(
        false,
      );
      expect(
        SourceMessageId.parse(candidate).ok,
        `SourceMessageId(${candidate})`,
      ).toBe(false);
    }

    expect(SchoolId.parse("school-001").ok).toBe(true);
    expect(SourceMessageId.parse("msg_01").ok).toBe(true);
  });

  test("validates MailAddress, SchoolDomain, MailMessageId, EpochMs, ByteLimit, and ContentFingerprint", () => {
    for (const badAddress of [
      "",
      "-a@example.com",
      "not-an-email",
      "a@b@example.com",
      "user@nodot",
      "user @example.com",
    ]) {
      expect(MailAddress.parse(badAddress).ok, badAddress).toBe(false);
    }
    const okAddress = MailAddress.parse("Parent.One@Example.COM");
    expect(okAddress.ok).toBe(true);
    if (okAddress.ok)
      expect(okAddress.value.value).toBe("parent.one@example.com");

    for (const badDomain of [
      "",
      "https://school.example.edu",
      "nodot",
      ".leading.example.edu",
      "trailing.example.edu.",
      "-bad.example.edu",
      "bad space.example.edu",
    ]) {
      expect(SchoolDomain.parse(badDomain).ok, badDomain).toBe(false);
    }
    const okDomain = SchoolDomain.parse("School.Example.EDU.AU");
    expect(okDomain.ok).toBe(true);
    if (okDomain.ok) expect(okDomain.value.value).toBe("school.example.edu.au");

    for (const badMessageId of [
      "",
      "has space",
      "gog:42",
      "eml-folder:42",
      "msg-1@compass.email",
      "<missing-at-sign>",
      "<a@b@c>",
      "<bad<nested>@compass.email>",
    ]) {
      expect(MailMessageId.parse(badMessageId).ok, badMessageId).toBe(false);
    }
    expect(MailMessageId.parse("<msg-1@compass.email>").ok).toBe(true);

    for (const badEpoch of [
      -1,
      1.5,
      Number.NaN,
      "",
      "-10",
      "abc",
      8_640_000_000_000_001,
      "9007199254740991",
    ]) {
      expect(EpochMs.parse(badEpoch).ok, String(badEpoch)).toBe(false);
    }
    expect(EpochMs.parse(8_640_000_000_000_000).ok).toBe(true);
    const okEpochNum = EpochMs.parse(1_765_872_000_000);
    const okEpochStr = EpochMs.parse("1765872000000");
    expect(okEpochNum.ok).toBe(true);
    expect(okEpochStr.ok).toBe(true);
    if (okEpochStr.ok) expect(okEpochStr.value.value).toBe(1_765_872_000_000);

    for (const badLimit of [0, -1, 1.5, Number.NaN, "100"]) {
      expect(ByteLimit.parse(badLimit).ok, String(badLimit)).toBe(false);
    }
    expect(ByteLimit.parse(1024).ok).toBe(true);

    expect(ContentFingerprint.parse("abc").ok).toBe(false);
    expect(ContentFingerprint.parse("G".repeat(64)).ok).toBe(false);
    const okFp = ContentFingerprint.parse("a".repeat(64));
    expect(okFp.ok).toBe(true);
  });
});
