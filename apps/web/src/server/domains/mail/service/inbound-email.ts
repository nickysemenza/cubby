import type { RetainedMailContent } from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/shared/sha256";
import { createLogger } from "@cubby/worker-tracing";
import PostalMime, { type Address, type Attachment } from "postal-mime";

import type { Database } from "~/server/db";
import {
  deriveInboundMessageId,
  INBOUND_EMAIL_MAX_ATTACHMENT_BYTES,
  INBOUND_EMAIL_MAX_ATTACHMENTS,
  INBOUND_EMAIL_MAX_BODY_CHARS,
  INBOUND_EMAIL_MAX_HEADERS_BYTES,
  INBOUND_EMAIL_MAX_MIME_DEPTH,
  INBOUND_EMAIL_MAX_RFC822_DEPTH,
  INBOUND_EMAIL_MAX_TOTAL_ATTACHMENT_BYTES,
  INBOUND_EMAIL_PROVIDER,
  type InboundEnvelopeVerification,
  type InboundTagRoute,
} from "~/server/domains/mail/policy/inbound-email";
import {
  discardStagedInboundAttachments,
  discardStagedInboundContent,
  findExistingInboundEmail,
  persistInboundEmail,
  resolveInboundMember,
  stageInboundAttachments,
  stageInboundContent,
  type InboundAttachmentDraft,
} from "~/server/domains/mail/repo/inbound-email";
import {
  productionOrderMailContentStorage,
  type OrderMailContentStorage,
} from "~/server/domains/mail/repo/order-mail-content-storage";
import {
  productionOrderMailAttachmentStorage,
  type OrderMailAttachmentStorage,
} from "~/server/domains/purchase-import/repo/gmail/attachment-storage";
import { startMailImport } from "~/server/domains/purchase-import/repo/mail-import-run";

const log = createLogger("inbound-email");

export type VerifiedInboundEnvelope = Extract<
  InboundEnvelopeVerification,
  { ok: true }
>;

type ParsedInboundAttachment = InboundAttachmentDraft & {
  size: number;
  skippedReason: "too_large" | "total_cap" | null;
};

export type ParsedInboundEmail = {
  messageId: string;
  checksum: string;
  sender: string | null;
  subject: string | null;
  receivedAt: Date;
  threadId: string | null;
  content: RetainedMailContent;
  attachments: ParsedInboundAttachment[];
  droppedAttachments: number;
};

/**
 * Read a `ReadableStream<Uint8Array>` up to `maxBytes`. Returns `null` and
 * cancels the stream as soon as cumulative bytes exceed `maxBytes`.
 */
export async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function formatAddress(address: Address | undefined): string | null {
  if (!address) return null;
  if ("group" in address && Array.isArray(address.group)) {
    const first = address.group[0];
    if (!first?.address) return null;
    return first.name?.trim()
      ? `${first.name.trim()} <${first.address.trim()}>`
      : first.address.trim();
  }
  const addr = address.address?.trim();
  if (!addr) return null;
  const name = address.name?.trim();
  return name ? `${name} <${addr}>` : addr;
}

function capText(value: string | undefined, maxChars: number): string | null {
  if (value === undefined) return null;
  if (!value.length) return null;
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function buildSnippet(
  bodyText: string | null,
  bodyHtml: string | null,
): string | null {
  const source =
    bodyText ??
    (bodyHtml
      ? bodyHtml
          .replace(/<style[\s\S]*?<\/style>/giu, " ")
          .replace(/<script[\s\S]*?<\/script>/giu, " ")
          .replace(/<[^>]+>/gu, " ")
      : null);
  if (!source) return null;
  const collapsed = source.replace(/\s+/gu, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > 200 ? collapsed.slice(0, 200) : collapsed;
}

function normalizeThreadId(
  inReplyTo: string | undefined,
  references: string | undefined,
): string | null {
  const raw =
    inReplyTo?.trim() || references?.trim().split(/\s+/u)[0]?.trim() || "";
  const cleaned = raw.replace(/^<+/u, "").replace(/>+$/u, "").trim();
  if (!cleaned) return null;
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

function parseReceivedDate(raw: string | undefined): Date {
  if (!raw?.trim()) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function attachmentBytes(attachment: Attachment): Uint8Array {
  const { content } = attachment;
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  return new TextEncoder().encode(content);
}

/** Parse RFC 5322 bytes with safe depth/header/body/attachment bounds. */
export async function parseInboundMimeMessage(
  rawBytes: Uint8Array,
  envelope: Pick<
    VerifiedInboundEnvelope,
    "inboxAddress" | "recipientAddress" | "verifiedSender" | "tag"
  >,
): Promise<ParsedInboundEmail> {
  const parsed = await PostalMime.parse(rawBytes, {
    attachmentEncoding: "arraybuffer",
    maxNestingDepth: INBOUND_EMAIL_MAX_MIME_DEPTH,
    maxHeadersSize: INBOUND_EMAIL_MAX_HEADERS_BYTES,
    maxRfc822NestingDepth: INBOUND_EMAIL_MAX_RFC822_DEPTH,
  });

  const headers: Record<string, string> = {};
  for (const header of parsed.headers) {
    const key = header.key.trim().toLowerCase();
    if (!key) continue;
    const value = header.value.trim();
    if (!value) continue;
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  headers["x-cubby-inbound-to"] = envelope.recipientAddress;
  headers["x-cubby-forwarded-by"] = envelope.verifiedSender;
  if (envelope.tag) {
    headers["x-cubby-inbound-tag"] = envelope.tag;
  }

  const messageId = await deriveInboundMessageId(
    parsed.messageId ?? headers["message-id"],
    rawBytes,
  );
  const bodyText = capText(parsed.text, INBOUND_EMAIL_MAX_BODY_CHARS);
  const bodyHtml = capText(parsed.html, INBOUND_EMAIL_MAX_BODY_CHARS);
  const snippet = buildSnippet(bodyText, bodyHtml);
  const sender =
    formatAddress(parsed.from) ??
    headers.from?.trim() ??
    envelope.verifiedSender;
  const subject = parsed.subject?.trim() || null;
  const receivedAt = parseReceivedDate(parsed.date);
  const threadId = normalizeThreadId(parsed.inReplyTo, parsed.references);

  const rawAttachments = parsed.attachments ?? [];
  const kept = rawAttachments.slice(0, INBOUND_EMAIL_MAX_ATTACHMENTS);
  const droppedAttachments = Math.max(
    0,
    rawAttachments.length - INBOUND_EMAIL_MAX_ATTACHMENTS,
  );

  const attachments: ParsedInboundAttachment[] = [];
  let retainedAttachmentBytes = 0;

  for (const [index, attachment] of kept.entries()) {
    const raw = attachmentBytes(attachment);
    const filename = attachment.filename?.trim() || `attachment-${index + 1}`;
    const mimeType =
      attachment.mimeType?.trim().toLowerCase() || "application/octet-stream";
    const sourceKey = `${INBOUND_EMAIL_PROVIDER}:${envelope.inboxAddress}:${messageId}:attachment:${index}`;

    let bytes: Uint8Array | null = raw;
    let skippedReason: ParsedInboundAttachment["skippedReason"] = null;

    if (raw.byteLength === 0) {
      bytes = null;
    } else if (raw.byteLength > INBOUND_EMAIL_MAX_ATTACHMENT_BYTES) {
      bytes = null;
      skippedReason = "too_large";
    } else if (
      retainedAttachmentBytes + raw.byteLength >
      INBOUND_EMAIL_MAX_TOTAL_ATTACHMENT_BYTES
    ) {
      bytes = null;
      skippedReason = "total_cap";
    } else {
      retainedAttachmentBytes += raw.byteLength;
    }

    const checksum = bytes
      ? await sha256Hex(bytes)
      : await sha256Hex(JSON.stringify({ sourceKey, data: null }));

    attachments.push({
      sourceKey,
      filename,
      mimeType,
      size: raw.byteLength,
      checksum,
      bytes,
      skippedReason,
    });
  }

  const checksum = await sha256Hex(
    JSON.stringify({
      headers,
      bodyText,
      bodyHtml,
      attachments: attachments.map(
        ({ sourceKey, filename, mimeType, size }) => ({
          sourceKey,
          filename,
          mimeType,
          size,
        }),
      ),
    }),
  );

  return {
    messageId,
    checksum,
    sender,
    subject,
    receivedAt,
    threadId,
    content: {
      snippet,
      bodyText,
      bodyHtml,
      headers,
    },
    attachments,
    droppedAttachments,
  };
}

export type InboundEmailIngestionPorts = {
  resolveMember?: typeof resolveInboundMember;
  findExisting?: typeof findExistingInboundEmail;
  stageContent?: typeof stageInboundContent;
  discardContent?: typeof discardStagedInboundContent;
  stageAttachments?: typeof stageInboundAttachments;
  discardAttachments?: typeof discardStagedInboundAttachments;
  persist?: typeof persistInboundEmail;
  storage?: OrderMailAttachmentStorage;
  contentStorage?: OrderMailContentStorage;
  admitPurchaseImport?: typeof startMailImport;
};

export type InboundEmailIngestionResult =
  | {
      outcome: "rejected";
      reason: string;
    }
  | {
      outcome: "duplicate";
      emailId: string;
      shortcode: string;
      orderMailId: string | null;
      messageId: string;
      tag: string | null;
    }
  | {
      outcome: "ingested";
      emailId: string;
      shortcode: string;
      orderMailId: string | null;
      messageId: string;
      tag: string | null;
      tagRoute: InboundTagRoute;
      attachmentCount: number;
      uploadedAttachmentCount: number;
      skippedAttachmentCount: number;
      purchaseImportAdmitted: boolean;
    };

/**
 * Ingest a verified inbound email into Cubby's existing Email / OrderMail /
 * OrderMailAttachment tables, deduplicating by deterministic messageId and
 * admitting purchase-tagged forwards directly to Mail import.
 */
export async function ingestVerifiedInboundEmail(
  db: Database,
  input: {
    rawBytes: Uint8Array;
    envelope: VerifiedInboundEnvelope;
  },
  ports: InboundEmailIngestionPorts = {},
): Promise<InboundEmailIngestionResult> {
  const resolveMember = ports.resolveMember ?? resolveInboundMember;
  const findExisting = ports.findExisting ?? findExistingInboundEmail;
  const stageContent = ports.stageContent ?? stageInboundContent;
  const discardContent = ports.discardContent ?? discardStagedInboundContent;
  const stageAttachments = ports.stageAttachments ?? stageInboundAttachments;
  const discardAttachments =
    ports.discardAttachments ?? discardStagedInboundAttachments;
  const persist = ports.persist ?? persistInboundEmail;
  const storage = ports.storage ?? productionOrderMailAttachmentStorage;
  const contentStorage =
    ports.contentStorage ?? productionOrderMailContentStorage;
  const admitPurchaseImport = ports.admitPurchaseImport ?? startMailImport;

  const member = await resolveMember(db, input.envelope.memberEmail);
  if (!member) {
    return {
      outcome: "rejected",
      reason: "Forwarding sender is not linked to a household member.",
    };
  }

  const parsed = await parseInboundMimeMessage(input.rawBytes, input.envelope);

  const existing = await findExisting(db, {
    ledgerPartyId: member.ledgerPartyId,
    mailboxId: input.envelope.inboxAddress,
    messageId: parsed.messageId,
  });
  if (existing) {
    return {
      outcome: "duplicate",
      emailId: existing.id,
      shortcode: existing.shortcode,
      orderMailId: existing.orderMailId,
      messageId: parsed.messageId,
      tag: input.envelope.tag,
    };
  }

  const stagedContent = await stageContent(db, parsed.content, contentStorage);
  let staged: Awaited<ReturnType<typeof stageAttachments>>;
  try {
    staged = await stageAttachments(db, parsed.attachments, storage);
  } catch (error) {
    await discardContent(db, stagedContent.key, contentStorage);
    throw error;
  }
  const stagedKeys = staged.flatMap((item) =>
    item.stagedKey ? [item.stagedKey] : [],
  );

  let persisted: Awaited<ReturnType<typeof persist>>;
  try {
    persisted = await persist(db, {
      ledgerPartyId: member.ledgerPartyId,
      mailboxId: input.envelope.inboxAddress,
      messageId: parsed.messageId,
      checksum: parsed.checksum,
      sender: parsed.sender,
      subject: parsed.subject,
      receivedAt: parsed.receivedAt,
      threadId: parsed.threadId,
      tag: input.envelope.tag,
      tagRoute: input.envelope.tagRoute,
      stagedContent,
      attachments: staged,
    });
  } catch (error) {
    await discardContent(db, stagedContent.key, contentStorage);
    await discardAttachments(db, stagedKeys, storage);
    throw error;
  }

  if (!persisted.created) {
    await discardContent(db, stagedContent.key, contentStorage);
    await discardAttachments(db, stagedKeys, storage);
    return {
      outcome: "duplicate",
      emailId: persisted.emailId,
      shortcode: persisted.shortcode,
      orderMailId: persisted.orderMailId,
      messageId: parsed.messageId,
      tag: input.envelope.tag,
    };
  }

  let purchaseImportAdmitted = false;
  if (input.envelope.tagRoute === "purchase" && persisted.orderMailId) {
    try {
      await admitPurchaseImport(db, {
        ledgerPartyId: member.ledgerPartyId,
        userId: member.userId,
        messageIds: [persisted.orderMailId],
        expectedChecksums: [
          {
            orderMailId: persisted.orderMailId,
            checksum: persisted.checksum,
          },
        ],
        memberRequested: true,
      });
      purchaseImportAdmitted = true;
    } catch (error) {
      // The Email and original bytes are already committed; do not fail SMTP
      // delivery if background import admission hits a transient condition.
      log.warn(
        "Inbound purchase-tagged email saved, but import admission failed",
        {
          emailId: persisted.emailId,
          shortcode: persisted.shortcode,
          error,
        },
      );
    }
  }

  return {
    outcome: "ingested",
    emailId: persisted.emailId,
    shortcode: persisted.shortcode,
    orderMailId: persisted.orderMailId,
    messageId: parsed.messageId,
    tag: input.envelope.tag,
    tagRoute: input.envelope.tagRoute,
    attachmentCount: parsed.attachments.length,
    uploadedAttachmentCount: stagedKeys.length,
    skippedAttachmentCount:
      parsed.droppedAttachments +
      parsed.attachments.filter((item) => item.skippedReason !== null).length,
    purchaseImportAdmitted,
  };
}
