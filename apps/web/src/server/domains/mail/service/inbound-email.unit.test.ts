import { parseEntityId, userId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vitest";

import type { Database } from "~/server/db";
import {
  INBOUND_EMAIL_MAX_ATTACHMENT_BYTES,
  INBOUND_EMAIL_MAX_ATTACHMENTS,
} from "~/server/domains/mail/policy/inbound-email";
import type { PersistInboundEmailInput } from "~/server/domains/mail/repo/inbound-email";

import {
  ingestVerifiedInboundEmail,
  parseInboundMimeMessage,
  readBoundedStream,
  type VerifiedInboundEnvelope,
} from "./inbound-email";

const MEMBER_PARTY_ID = parseEntityId(
  "ledgerParty",
  "11111111-1111-4111-8111-111111111111",
);
const MEMBER_USER_ID = userId.parse("user-alice-synthetic");
const EMAIL_ID = parseEntityId("email", "22222222-2222-4222-8222-222222222222");
const ORDER_MAIL_ID = "33333333-3333-4333-8333-333333333333";

function makeEnvelope(
  overrides: Partial<VerifiedInboundEnvelope> = {},
): VerifiedInboundEnvelope {
  return {
    ok: true,
    inboxAddress: "inbox@cubby.nickysemenza.com",
    recipientAddress: "inbox@cubby.nickysemenza.com",
    tag: null,
    tagRoute: "untagged",
    verifiedSender: "alice@example.com",
    memberEmail: "alice@example.com",
    authservId: "mx.cloudflare.net",
    ...overrides,
  };
}

function buildMultipartEmail(options: {
  messageId?: string;
  subject?: string;
  text?: string;
  html?: string;
  attachments?: Array<{
    filename: string;
    mimeType: string;
    contentBase64: string;
  }>;
}): Uint8Array {
  const boundary = "cubby-boundary-001";
  const parts: string[] = [];
  if (options.text) {
    parts.push(
      `--${boundary}\r\nContent-Type: text/plain; charset="utf-8"\r\n\r\n${options.text}\r\n`,
    );
  }
  if (options.html) {
    parts.push(
      `--${boundary}\r\nContent-Type: text/html; charset="utf-8"\r\n\r\n${options.html}\r\n`,
    );
  }
  for (const attachment of options.attachments ?? []) {
    parts.push(
      `--${boundary}\r\n` +
        `Content-Type: ${attachment.mimeType}; name="${attachment.filename}"\r\n` +
        `Content-Disposition: attachment; filename="${attachment.filename}"\r\n` +
        `Content-Transfer-Encoding: base64\r\n\r\n` +
        `${attachment.contentBase64}\r\n`,
    );
  }
  parts.push(`--${boundary}--\r\n`);

  const headers = [
    `From: Alice Example <alice@example.com>`,
    `To: inbox@cubby.nickysemenza.com`,
    `Subject: ${options.subject ?? "Fwd: Order #SYN-1001"}`,
    `Date: Fri, 04 Dec 2026 12:30:00 +0000`,
    ...(options.messageId ? [`Message-ID: ${options.messageId}`] : []),
    `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];

  return new TextEncoder().encode(
    `${headers.join("\r\n")}\r\n\r\n${parts.join("")}`,
  );
}

describe("inbound email service", () => {
  it("parses RFC 5322 multipart MIME with attachments and preserves +tag headers", async () => {
    const pdfPayload = Buffer.from("%PDF-1.4 synthetic receipt").toString(
      "base64",
    );
    const raw = buildMultipartEmail({
      messageId: "<receipt-1001@mail.example.com>",
      subject: "Fwd: Hardware Store Receipt",
      text: "Total: $42.50 for synthetic widget.",
      html: "<p>Total: <strong>$42.50</strong> for synthetic widget.</p>",
      attachments: [
        {
          filename: "receipt.pdf",
          mimeType: "application/pdf",
          contentBase64: pdfPayload,
        },
      ],
    });

    const parsed = await parseInboundMimeMessage(
      raw,
      makeEnvelope({
        recipientAddress: "inbox+recipe@cubby.nickysemenza.com",
        tag: "recipe",
        tagRoute: "tagged_other",
      }),
    );

    expect(parsed.subject).toBe("Fwd: Hardware Store Receipt");
    expect(parsed.sender).toBe("Alice Example <alice@example.com>");
    expect(parsed.content.bodyText).toContain("$42.50");
    expect(parsed.content.bodyHtml).toContain("<strong>$42.50</strong>");
    expect(parsed.content.headers?.["x-cubby-inbound-tag"]).toBe("recipe");
    expect(parsed.content.headers?.["x-cubby-forwarded-by"]).toBe(
      "alice@example.com",
    );
    expect(parsed.content.headers?.["x-cubby-inbound-to"]).toBe(
      "inbox+recipe@cubby.nickysemenza.com",
    );
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe("receipt.pdf");
    expect(parsed.attachments[0]?.mimeType).toBe("application/pdf");
    expect(parsed.attachments[0]?.bytes?.byteLength).toBeGreaterThan(0);
    expect(parsed.attachments[0]?.sourceKey).toBe(
      `inbound:inbox@cubby.nickysemenza.com:${parsed.messageId}:attachment:0`,
    );
  });

  it("enforces attachment count and per-attachment byte caps", async () => {
    const oversizedBytes = new Uint8Array(
      INBOUND_EMAIL_MAX_ATTACHMENT_BYTES + 64,
    ).fill(0x41);
    const smallPayload = Buffer.from("small-pdf").toString("base64");
    const attachments = [
      {
        filename: "oversized.pdf",
        mimeType: "application/pdf",
        contentBase64: Buffer.from(oversizedBytes).toString("base64"),
      },
      ...Array.from({ length: INBOUND_EMAIL_MAX_ATTACHMENTS + 2 }, (_, i) => ({
        filename: `part-${i + 1}.txt`,
        mimeType: "text/plain",
        contentBase64: smallPayload,
      })),
    ];

    const raw = buildMultipartEmail({
      messageId: "<caps-test@mail.example.com>",
      text: "Many attachments",
      attachments,
    });

    const parsed = await parseInboundMimeMessage(raw, makeEnvelope());
    expect(parsed.attachments).toHaveLength(INBOUND_EMAIL_MAX_ATTACHMENTS);
    expect(parsed.droppedAttachments).toBe(3);
    expect(parsed.attachments[0]?.bytes).toBeNull();
    expect(parsed.attachments[0]?.skippedReason).toBe("too_large");
    expect(parsed.attachments[1]?.bytes).not.toBeNull();
  });

  it("enforces strict stream byte cap in readBoundedStream", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60));
        controller.enqueue(new Uint8Array(60));
        controller.close();
      },
    });
    expect(await readBoundedStream(stream, 100)).toBeNull();
  });

  it("deduplicates repeated Message-ID deliveries without uploading or persisting twice", async () => {
    const db = fromPartial<Database>({});
    const raw = buildMultipartEmail({
      messageId: "<dup-001@mail.example.com>",
      text: "Duplicate delivery check",
    });

    const stageContent = vi.fn();
    const stageAttachments = vi.fn();
    const persist = vi.fn();
    const result = await ingestVerifiedInboundEmail(
      db,
      { rawBytes: raw, envelope: makeEnvelope() },
      {
        resolveMember: async () => ({
          ledgerPartyId: MEMBER_PARTY_ID,
          userId: MEMBER_USER_ID,
          name: "Alice",
        }),
        findExisting: async () => ({
          id: EMAIL_ID,
          shortcode: "EML-1001",
          orderMailId: ORDER_MAIL_ID,
          checksum: "a".repeat(64),
        }),
        stageContent,
        stageAttachments,
        persist,
      },
    );

    expect(result.outcome).toBe("duplicate");
    expect(stageContent).not.toHaveBeenCalled();
    expect(stageAttachments).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it("admits purchase-tagged forwards to Mail import and skips import admission for +recipe", async () => {
    const db = fromPartial<Database>({});
    const raw = buildMultipartEmail({
      messageId: "<purchase-tag-001@mail.example.com>",
      subject: "Order Confirmation #SYN-2002",
      text: "Your order #SYN-2002 total is $19.99",
    });

    const capturedPersist: PersistInboundEmailInput[] = [];
    const admitPurchaseImport = vi.fn(async () => []);

    const purchaseResult = await ingestVerifiedInboundEmail(
      db,
      {
        rawBytes: raw,
        envelope: makeEnvelope({
          recipientAddress: "inbox+purchase@cubby.nickysemenza.com",
          tag: "purchase",
          tagRoute: "purchase",
        }),
      },
      {
        resolveMember: async () => ({
          ledgerPartyId: MEMBER_PARTY_ID,
          userId: MEMBER_USER_ID,
          name: "Alice",
        }),
        findExisting: async () => null,
        stageContent: async () => ({
          orderMailId: ORDER_MAIL_ID,
          key: `order-mail-content/${ORDER_MAIL_ID}/attempt-1.json.gz`,
          hasRetainedText: true,
          hasRetainedBody: true,
          headers: null,
        }),
        stageAttachments: async () => [],
        persist: async (_db, input) => {
          capturedPersist.push(input);
          return {
            created: true,
            emailId: EMAIL_ID,
            shortcode: "EML-2002",
            orderMailId: ORDER_MAIL_ID,
            checksum: input.checksum,
          };
        },
        admitPurchaseImport,
      },
    );

    expect(purchaseResult).toMatchObject({
      outcome: "ingested",
      purchaseImportAdmitted: true,
      tag: "purchase",
    });
    expect(admitPurchaseImport).toHaveBeenCalledTimes(1);
    expect(capturedPersist[0]?.tagRoute).toBe("purchase");

    admitPurchaseImport.mockClear();
    const recipeResult = await ingestVerifiedInboundEmail(
      db,
      {
        rawBytes: raw,
        envelope: makeEnvelope({
          recipientAddress: "inbox+recipe@cubby.nickysemenza.com",
          tag: "recipe",
          tagRoute: "tagged_other",
        }),
      },
      {
        resolveMember: async () => ({
          ledgerPartyId: MEMBER_PARTY_ID,
          userId: MEMBER_USER_ID,
          name: "Alice",
        }),
        findExisting: async () => null,
        stageContent: async () => ({
          orderMailId: ORDER_MAIL_ID,
          key: `order-mail-content/${ORDER_MAIL_ID}/attempt-1.json.gz`,
          hasRetainedText: true,
          hasRetainedBody: true,
          headers: null,
        }),
        stageAttachments: async () => [],
        persist: async (_db, input) => ({
          created: true,
          emailId: EMAIL_ID,
          shortcode: "EML-2003",
          orderMailId: ORDER_MAIL_ID,
          checksum: input.checksum,
        }),
        admitPurchaseImport,
      },
    );

    expect(recipeResult).toMatchObject({
      outcome: "ingested",
      purchaseImportAdmitted: false,
      tag: "recipe",
    });
    expect(admitPurchaseImport).not.toHaveBeenCalled();
  });
});
