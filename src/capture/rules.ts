import type { ContentFingerprint } from "../mail/rules.ts";

export const maxCaptureBytes = 50 * 1024 * 1024;

const docxContentType =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const captureFormatRules = [
  {
    kind: "binary",
    extension: ".pdf",
    contentType: "application/pdf",
    magicBytes: [0x25, 0x50, 0x44, 0x46, 0x2d],
  },
  {
    kind: "binary",
    extension: ".docx",
    contentType: docxContentType,
    magicBytes: [0x50, 0x4b, 0x03, 0x04],
  },
  {
    kind: "binary",
    extension: ".png",
    contentType: "image/png",
    magicBytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  },
  {
    kind: "binary",
    extension: ".jpg",
    contentType: "image/jpeg",
    magicBytes: [0xff, 0xd8, 0xff],
  },
  {
    kind: "binary",
    extension: ".jpeg",
    contentType: "image/jpeg",
    magicBytes: [0xff, 0xd8, 0xff],
  },
  { kind: "text", extension: ".txt", contentType: "text/plain" },
  { kind: "text", extension: ".md", contentType: "text/markdown" },
] as const;

export type CaptureFormatRule = (typeof captureFormatRules)[number];
type CaptureExtension = CaptureFormatRule["extension"];
type CaptureContentType = CaptureFormatRule["contentType"];

export type CapturePayload = {
  readonly path: string;
  readonly extension: CaptureExtension;
  readonly contentType: CaptureContentType;
  readonly sizeBytes: number;
  readonly fingerprint: ContentFingerprint;
};

export const captureContentTypes: ReadonlySet<string> = new Set(
  captureFormatRules.map((spec) => spec.contentType),
);
