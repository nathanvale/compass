export const effectiveSinceMs = 1_765_872_000_000;
export const untilMs = 1_765_958_400_000;
export const pdfBytes = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n",
  "utf8",
);
const identicalImageBytes = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);

export function buildEmlFixture(options: {
  readonly messageId: string;
  readonly dateHeader: string;
  readonly subject: string;
  readonly from: string;
  readonly boundary: string;
  readonly includeAttachments?: boolean;
}): string {
  const b = options.boundary;
  const rel = `${b}_rel`;
  const lines = [
    `From: ${options.from}`,
    "To: parent@example.com",
    `Subject: ${options.subject}`,
    `Date: ${options.dateHeader}`,
    `Message-ID: ${options.messageId}`,
    "X-CompassSchoolId: school-001",
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${b}"`,
    "",
    `--${b}`,
    `Content-Type: multipart/related; boundary="${rel}"`,
    "",
    `--${rel}`,
    'Content-Type: text/plain; charset="utf-8"',
    "",
    `Plain body for ${options.subject}.`,
    `--${rel}`,
    'Content-Type: text/css; name="related-only.css"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("body { color: #000; }", "utf8").toString("base64"),
    `--${rel}`,
    'Content-Type: image/png; name="sig.png"',
    'Content-Disposition: inline; filename="sig.png"',
    "Content-ID: <sig-1@example.com>",
    "Content-Transfer-Encoding: base64",
    "",
    identicalImageBytes.toString("base64"),
    `--${rel}--`,
  ];
  if (options.includeAttachments === true) {
    lines.push(
      `--${b}`,
      'Content-Type: application/pdf; name="inline-only.pdf"',
      'Content-Disposition: inline; filename="inline-only.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      pdfBytes.toString("base64"),
      `--${b}`,
      'Content-Type: application/pdf; name="cid-only.pdf"',
      "Content-ID: <cid-only@example.com>",
      "Content-Transfer-Encoding: base64",
      "",
      pdfBytes.toString("base64"),
      `--${b}`,
      'Content-Type: image/png; name="photo.png"',
      'Content-Disposition: attachment; filename="photo.png"',
      "Content-Transfer-Encoding: base64",
      "",
      identicalImageBytes.toString("base64"),
      `--${b}`,
      'Content-Type: application/pdf; name="permission.pdf"',
      'Content-Disposition: attachment; filename="permission.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      pdfBytes.toString("base64"),
      `--${b}`,
      'Content-Type: application/pdf; name="unnamed-disp.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      pdfBytes.toString("base64"),
    );
  }
  lines.push(`--${b}--`, "");
  return lines.join("\r\n");
}

export function buildGogFullMessageFixture(options: {
  readonly id: string;
  readonly internalDateMs: number;
  readonly dateHeader: string;
  readonly subject: string;
  readonly messageId: string;
  readonly includeAttachments: boolean;
}) {
  const parts: unknown[] = [
    {
      partId: "0",
      mimeType: "multipart/related",
      filename: "",
      headers: [
        { name: "Content-Type", value: 'multipart/related; boundary="rel"' },
      ],
      body: { size: 0 },
      parts: [
        {
          partId: "0.0",
          mimeType: "text/plain",
          filename: "",
          headers: [
            { name: "Content-Type", value: 'text/plain; charset="utf-8"' },
          ],
          body: {
            size: 24,
            data: Buffer.from(
              `Plain body for ${options.subject}.`,
              "utf8",
            ).toString("base64url"),
          },
        },
        {
          partId: "0.1",
          mimeType: "text/css",
          filename: "related-only.css",
          headers: [
            {
              name: "Content-Type",
              value: 'text/css; name="related-only.css"',
            },
          ],
          body: {
            attachmentId: "att_related_css",
            size: 21,
          },
        },
        {
          partId: "0.2",
          mimeType: "image/png",
          filename: "sig.png",
          headers: [
            {
              name: "Content-Disposition",
              value: 'inline; filename="sig.png"',
            },
            { name: "Content-ID", value: "<sig-1@example.com>" },
          ],
          body: {
            attachmentId: "att_inline_sig",
            size: identicalImageBytes.length,
          },
        },
      ],
    },
  ];
  if (options.includeAttachments) {
    const attachmentSpecs = [
      [
        "1",
        "application/pdf",
        "inline-only.pdf",
        "Content-Disposition",
        'inline; filename="inline-only.pdf"',
        "att_inline_only",
        pdfBytes.length,
      ],
      [
        "2",
        "application/pdf",
        "cid-only.pdf",
        "Content-ID",
        "<cid-only@example.com>",
        "att_cid_only",
        pdfBytes.length,
      ],
      [
        "3",
        "image/png",
        "photo.png",
        "Content-Disposition",
        'attachment; filename="photo.png"',
        "att_photo",
        identicalImageBytes.length,
      ],
      [
        "4",
        "application/pdf",
        "permission.pdf",
        "Content-Disposition",
        'attachment; filename="permission.pdf"',
        "att_pdf",
        pdfBytes.length,
      ],
      [
        "5",
        "application/pdf",
        "unnamed-disp.pdf",
        "Content-Type",
        'application/pdf; name="unnamed-disp.pdf"',
        "att_nodisp_pdf",
        pdfBytes.length,
      ],
    ] as const;
    for (const [
      partId,
      mimeType,
      filename,
      hName,
      hVal,
      attachmentId,
      size,
    ] of attachmentSpecs) {
      parts.push({
        partId,
        mimeType,
        filename,
        headers: [{ name: hName, value: hVal }],
        body: { attachmentId, size },
      });
    }
  }
  return {
    attachments: [
      {
        attachmentId: "att_inline_sig",
        filename: "sig.png",
        mimeType: "image/png",
        size: identicalImageBytes.length,
      },
    ],
    body: `Plain body for ${options.subject}.`,
    headers: {
      bcc: "",
      cc: "",
      date: options.dateHeader,
      from: "Compass <compass@compass.email>",
      in_reply_to: "",
      message_id: options.messageId,
      references: "",
      reply_to: "",
      subject: options.subject,
      to: "parent@example.com",
    },
    message: {
      id: options.id,
      threadId: `thr_${options.id}`,
      historyId: "9001",
      internalDate: String(options.internalDateMs),
      labelIds: ["INBOX"],
      sizeEstimate: 2048,
      snippet: options.subject,
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: "Compass <compass@compass.email>" },
          { name: "Subject", value: options.subject },
          { name: "Date", value: options.dateHeader },
          { name: "Message-ID", value: options.messageId },
          { name: "X-CompassSchoolId", value: "school-001" },
        ],
        body: { size: 0 },
        parts,
      },
    },
  };
}
