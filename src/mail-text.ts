type TextDecoderLabel = NonNullable<
  ConstructorParameters<typeof TextDecoder>[0]
>;

const charsetLabelMap: ReadonlyMap<string, TextDecoderLabel> = new Map<
  string,
  TextDecoderLabel
>([
  ["utf-8", "utf-8"],
  ["utf8", "utf-8"],
  ["unicode-1-1-utf-8", "utf-8"],
  ["us-ascii", "utf-8"],
  ["ascii", "utf-8"],
  ["iso-8859-1", "iso-8859-1"],
  ["iso8859-1", "iso-8859-1"],
  ["iso_8859-1", "iso-8859-1"],
  ["latin1", "iso-8859-1"],
  ["l1", "iso-8859-1"],
  ["windows-1252", "windows-1252"],
  ["cp1252", "windows-1252"],
  ["x-cp1252", "windows-1252"],
  ["windows-1250", "windows-1250"],
  ["cp1250", "windows-1250"],
  ["windows-1251", "windows-1251"],
  ["cp1251", "windows-1251"],
  ["windows-1253", "windows-1253"],
  ["windows-1254", "windows-1254"],
  ["windows-1255", "windows-1255"],
  ["windows-1256", "windows-1256"],
  ["windows-1257", "windows-1257"],
  ["windows-1258", "windows-1258"],
  ["iso-8859-2", "iso-8859-2"],
  ["iso-8859-3", "iso-8859-3"],
  ["iso-8859-4", "iso-8859-4"],
  ["iso-8859-5", "iso-8859-5"],
  ["iso-8859-6", "iso-8859-6"],
  ["iso-8859-7", "iso-8859-7"],
  ["iso-8859-8", "iso-8859-8"],
  ["iso-8859-10", "iso-8859-10"],
  ["iso-8859-13", "iso-8859-13"],
  ["iso-8859-14", "iso-8859-14"],
  ["iso-8859-15", "iso-8859-15"],
  ["iso-8859-16", "iso-8859-16"],
  ["utf-16le", "utf-16le"],
  ["utf-16be", "utf-16be"],
  ["koi8-r", "koi8-r"],
  ["koi8-u", "koi8-u"],
  ["macintosh", "macintosh"],
  ["shift_jis", "shift_jis"],
  ["euc-jp", "euc-jp"],
  ["iso-2022-jp", "iso-2022-jp"],
  ["gbk", "gbk"],
  ["gb18030", "gb18030"],
  ["big5", "big5"],
  ["euc-kr", "euc-kr"],
]);

const strictBase64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const strictBase64UrlPattern = /^[A-Za-z0-9_-]+={0,2}$/;
const encodedWordPattern = /=\?([^\s?]+)\?([bBqQ])\?([^\s?]*)\?=/g;
const linearWhitespacePattern = /^[ \t\r\n]+$/;
const charsetParamPattern = /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]+))/i;

function decodeStrictBase64(raw: string): Buffer | null {
  const cleaned = raw.replace(/\s+/g, "");
  if (cleaned.length === 0) return Buffer.alloc(0);
  if (!strictBase64Pattern.test(cleaned)) return null;
  if (cleaned.length % 4 === 1) return null;
  if (cleaned.includes("=") && cleaned.length % 4 !== 0) return null;
  const unpaddedLen = cleaned.endsWith("==")
    ? cleaned.length - 2
    : cleaned.endsWith("=")
      ? cleaned.length - 1
      : cleaned.length;
  if (unpaddedLen % 4 === 1) return null;
  return Buffer.from(cleaned, "base64");
}

export function readMailDataSize(raw: string): number | null {
  if (raw.length === 0 || !strictBase64UrlPattern.test(raw)) return null;
  if (raw.includes("=") && raw.length % 4 !== 0) return null;
  const unpaddedLen = raw.endsWith("==")
    ? raw.length - 2
    : raw.endsWith("=")
      ? raw.length - 1
      : raw.length;
  if (unpaddedLen % 4 === 1) return null;
  return Math.floor((unpaddedLen * 3) / 4);
}

export function readMailDataBytes(raw: string): Buffer | null {
  if (readMailDataSize(raw) === null) return null;
  return Buffer.from(raw, "base64url");
}

function resolveCharsetLabel(
  charset: string | undefined,
): TextDecoderLabel | undefined {
  if (charset === undefined) return undefined;
  const normalized = charset
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  return charsetLabelMap.get(normalized);
}

export function readMailTextPart(
  bytes: Buffer,
  contentTypeHeader: string | undefined,
): string {
  const match =
    contentTypeHeader === undefined
      ? null
      : charsetParamPattern.exec(contentTypeHeader);
  const label = resolveCharsetLabel(match?.[1] ?? match?.[2]);
  if (label !== undefined) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch (error) {
      if (!(error instanceof RangeError) && !(error instanceof TypeError))
        throw error;
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

const passthroughTransferEncodings: ReadonlySet<string> = new Set([
  "7bit",
  "8bit",
  "binary",
]);

function decodeHexEscapedBytes(
  input: string,
  underscoreAsSpace: boolean,
): Buffer | null {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (underscoreAsSpace && ch === "_") {
      bytes.push(0x20);
      continue;
    }
    if (ch === "=") {
      if (i + 2 >= input.length) return null;
      const hex = input.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
      continue;
    }
    bytes.push(input.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

export function readMailBodyBytes(
  bodyLatin1: string,
  encoding: string | undefined,
): Buffer | null {
  const lower = (encoding ?? "7bit").trim().toLowerCase();
  if (lower === "base64") return decodeStrictBase64(bodyLatin1);
  if (lower === "quoted-printable")
    return decodeHexEscapedBytes(bodyLatin1.replace(/=\r?\n/g, ""), false);
  if (passthroughTransferEncodings.has(lower))
    return Buffer.from(bodyLatin1, "latin1");
  return null;
}

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

type SubjectToken =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "decoded";
      readonly label: TextDecoderLabel;
      readonly bytes: Buffer;
      readonly raw: string;
    };

function decodeEncodedWordToken(
  fullMatch: string,
  rawCharset: string,
  encoding: string,
  payload: string,
): SubjectToken {
  const label = resolveCharsetLabel(rawCharset.split("*")[0]);
  if (label === undefined) return { kind: "text", text: fullMatch };
  if (encoding.toUpperCase() === "B") {
    const bytes = decodeStrictBase64(payload);
    if (bytes === null) return { kind: "text", text: fullMatch };
    return { kind: "decoded", label, bytes, raw: fullMatch };
  }
  if (hasNonAscii(payload)) return { kind: "text", text: fullMatch };
  const bytes = decodeHexEscapedBytes(payload, true);
  if (bytes === null) return { kind: "text", text: fullMatch };
  return {
    kind: "decoded",
    label,
    bytes,
    raw: fullMatch,
  };
}

function flushDecodedRun(
  label: TextDecoderLabel,
  chunks: readonly Buffer[],
  rawParts: readonly string[],
): string {
  try {
    return new TextDecoder(label).decode(Buffer.concat(chunks));
  } catch (error) {
    if (!(error instanceof RangeError) && !(error instanceof TypeError))
      throw error;
    return rawParts.join("");
  }
}

function tokenizeMailSubject(raw: string): readonly SubjectToken[] {
  const tokens: SubjectToken[] = [];
  let lastIndex = 0;
  for (const match of raw.matchAll(encodedWordPattern)) {
    const index = match.index;
    if (index > lastIndex) {
      tokens.push({ kind: "text", text: raw.slice(lastIndex, index) });
    }
    tokens.push(
      decodeEncodedWordToken(
        match[0],
        match[1] ?? "",
        match[2] ?? "",
        match[3] ?? "",
      ),
    );
    lastIndex = index + match[0].length;
  }
  if (lastIndex < raw.length) {
    tokens.push({ kind: "text", text: raw.slice(lastIndex) });
  }
  return tokens;
}

export function readMailSubject(raw: string): string {
  if (!raw.includes("=?")) return raw;
  const tokens = tokenizeMailSubject(raw);
  const out: string[] = [];
  let runLabel: TextDecoderLabel | undefined = undefined;
  let runChunks: Buffer[] = [];
  let runRaw: string[] = [];

  const flush = (): void => {
    if (runLabel === undefined) return;
    out.push(flushDecodedRun(runLabel, runChunks, runRaw));
    runLabel = undefined;
    runChunks = [];
    runRaw = [];
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (token.kind === "decoded") {
      if (runLabel !== token.label) {
        flush();
        runLabel = token.label;
      }
      runChunks.push(token.bytes);
      runRaw.push(token.raw);
      continue;
    }
    if (
      runLabel !== undefined &&
      tokens[i + 1]?.kind === "decoded" &&
      linearWhitespacePattern.test(token.text)
    ) {
      continue;
    }
    flush();
    out.push(token.text);
  }
  flush();
  return out.join("");
}
