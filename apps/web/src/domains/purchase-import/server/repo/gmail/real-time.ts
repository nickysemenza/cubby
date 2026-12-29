import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  MAIL_ATTACHMENT_MAX_BYTES,
  mailAttachmentOriginal,
  mailReadInput,
  mailReadOut,
  type MailReadInput,
} from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";

import { originalChecksum } from "~/domains/purchase-import/server/repo/gmail/checksum";
import { normalizeMessage } from "~/domains/purchase-import/server/repo/gmail/normalize";
import {
  GmailApiError,
  type GmailAttachmentPayload,
  type GmailOrderMailAttachment,
} from "~/domains/purchase-import/server/repo/gmail/types";
import { hasExcludedGmailLabel } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { decodeBase64Url, encodeBase64 } from "~/lib/base64";
import type { Database } from "~/server/db";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, email as emailTable, run } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { recordEmailRetrievalFailure } from "./observations";
import { gmailProviderForUser } from "./provider";
import { mailReadContent } from "./read-content";

/**
 * Gmail answers 404 once the original left the mailbox (deleted, or purged
 * from Trash). That is the caller's missing Email, not a server fault; the
 * retained Email, its source and history stay as they were.
 */
export function missingGmailOriginal(error: unknown): unknown {
  return error instanceof GmailApiError && error.status === 404
    ? createAppError(
        "EMAIL_NOT_FOUND",
        "Gmail no longer has this original; it was deleted from the mailbox. The retained Email and its history are unchanged.",
        error,
      )
    : error;
}

/** Spam and Trash stay excluded: a refusal the member can act on, not a fault. */
export function excludedGmailOriginal(subject: string) {
  return createAppError(
    "MAIL_REQUEST_REFUSED",
    `${subject} is in Spam or Trash, which Cubby never reads. Move it back to the inbox in Gmail first.`,
  );
}

export async function exactMemberEmail(
  db: Database,
  input: MailReadInput,
  actor: ActorContext,
  lock?: "update",
) {
  requireMemberControl(actor);
  const query = getDb(db)
    .select({ email: emailTable, connectedAccountId: account.id })
    .from(emailTable)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, emailTable.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .innerJoin(
      account,
      and(
        eq(account.userId, actor.userId),
        eq(account.providerId, "google"),
        eq(account.accountId, emailTable.mailboxId),
      ),
    )
    .where(
      and(
        eq(emailTable.provider, "gmail"),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  const [email] = await query;
  if (!email)
    throw createAppError(
      "EMAIL_NOT_FOUND",
      "No live Email in this exact connected mailbox belongs to this member.",
    );
  if (!lock) return email;
  const reference = email.email;
  const [owner] = await getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, reference.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .for("no key update");
  if (!owner)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email member owner changed before locking.",
    );
  const [connected] = await getDb(db)
    .select({ id: account.id })
    .from(account)
    .where(
      and(
        eq(account.userId, actor.userId),
        eq(account.providerId, "google"),
        eq(account.accountId, input.mailboxId),
      ),
    )
    .for("update");
  // The same mailbox tuple can reappear after unlink/reconnect with a new row.
  if (!connected || connected.id !== email.connectedAccountId)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email connected account changed before locking.",
    );
  if (reference.runId)
    await getDb(db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.id, reference.runId))
      .for("update");
  const [current] = await getDb(db)
    .select()
    .from(emailTable)
    .where(
      and(
        eq(emailTable.id, reference.id),
        eq(emailTable.ledgerPartyId, owner.id),
        eq(emailTable.provider, "gmail"),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
        notDeleted(emailTable),
      ),
    )
    .for("update")
    .limit(1);
  if (!current || current.runId !== reference.runId)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email original assignment or ownership changed before locking.",
    );
  return { email: current, connectedAccountId: connected.id };
}
export function boundedAttachment(
  attachment: GmailOrderMailAttachment,
  payload: GmailAttachmentPayload,
) {
  const encoded = payload.data;
  if (!encoded) throw new Error("Gmail attachment original returned no bytes.");
  if (
    attachment.size > MAIL_ATTACHMENT_MAX_BYTES ||
    (payload.size ?? 0) > MAIL_ATTACHMENT_MAX_BYTES ||
    encoded.length > Math.ceil(MAIL_ATTACHMENT_MAX_BYTES / 3) * 4
  )
    throw new Error("Gmail attachment original exceeds the 3 MiB byte limit.");
  const bytes = decodeBase64Url(encoded);
  if (bytes.byteLength > MAIL_ATTACHMENT_MAX_BYTES)
    throw new Error("Gmail attachment original exceeds the 3 MiB byte limit.");
  if (
    (attachment.size > 0 && attachment.size !== bytes.byteLength) ||
    (payload.size !== undefined && payload.size !== bytes.byteLength)
  )
    throw new Error(
      "Gmail attachment original size changed from its message descriptor.",
    );
  return bytes;
}
/** Member-only original read: provider bytes never become retained evidence or import authority. */
export async function readEmailOriginalTransient(
  db: Database,
  rawInput: MailReadInput,
  actor: ActorContext,
): Promise<z.infer<typeof mailReadOut>> {
  const input = mailReadInput.parse(rawInput);
  const { email, connectedAccountId } = await exactMemberEmail(
    db,
    input,
    actor,
  );
  const providerCall = async <T>(
    read: () => Promise<T>,
    kind?: "message" | "attachment",
  ): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      await recordEmailRetrievalFailure(db, {
        ledgerPartyId: email.ledgerPartyId,
        mailboxId: input.mailboxId,
        messageId: input.messageId,
        httpStatus: error instanceof GmailApiError ? error.status : null,
        error: error instanceof Error ? error.message : String(error),
      });
      if (kind === "message") throw missingGmailOriginal(error);
      if (
        kind === "attachment" &&
        error instanceof GmailApiError &&
        error.status === 404
      )
        throw createAppError(
          "MAIL_REQUEST_REFUSED",
          "Gmail no longer has the requested attachment original.",
          error,
        );
      throw error;
    }
  };
  const provider = await providerCall(() =>
    gmailProviderForUser(db, actor.userId, input.mailboxId),
  );
  const message = await providerCall(
    () => provider.getMessage(input.messageId),
    "message",
  );
  if (message.id !== input.messageId)
    throw new Error("Gmail original response message identity changed.");
  const normalized = normalizeMessage(input.mailboxId, message);
  if (hasExcludedGmailLabel(normalized.mail.labelIds))
    throw excludedGmailOriginal("This Gmail original");
  const requested = input.attachmentId
    ? normalized.attachments.find(
        (part) => part.attachmentId === input.attachmentId,
      )
    : undefined;
  if (input.attachmentId && !requested)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "That attachment does not belong to this exact current Email; list its attachments with mail_read first.",
    );
  let originalAttachment: z.infer<typeof mailAttachmentOriginal> | undefined;
  if (requested) {
    if (requested.size > MAIL_ATTACHMENT_MAX_BYTES)
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "Gmail attachment original exceeds the 3 MiB byte limit.",
      );
    const payload = requested.dataBase64Url
      ? { data: requested.dataBase64Url, size: requested.size }
      : await providerCall(
          () => provider.getAttachment(input.messageId, input.attachmentId!),
          "attachment",
        );
    const bytes = boundedAttachment(requested, payload);
    originalAttachment = mailAttachmentOriginal.parse({
      attachmentId: input.attachmentId,
      filename: requested.filename,
      mimeType: requested.mimeType,
      checksum: await sha256Hex(bytes),
      dataBase64: encodeBase64(bytes),
    });
  }
  const current = await exactMemberEmail(db, input, actor);
  if (
    current.email.id !== email.id ||
    current.connectedAccountId !== connectedAccountId
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email or connected account changed during the Gmail original read.",
    );
  return mailReadOut.parse({
    ...input,
    id: parseShortcodeFor("email", email.shortcode),
    threadId: normalized.mail.threadId,
    checksum: await originalChecksum(normalized),
    sender: normalized.mail.headers.from ?? null,
    subject: normalized.mail.headers.subject ?? null,
    receivedAt: normalized.mail.internalDate,
    content: mailReadContent(normalized.mail, input),
    attachments: normalized.attachments
      .filter((part) => part.attachmentId !== null)
      .map((part) => ({
        attachmentId: part.attachmentId,
        filename: part.filename,
        mimeType: part.mimeType,
        checksum:
          part.attachmentId === originalAttachment?.attachmentId
            ? originalAttachment?.checksum
            : null,
      })),
    originalAttachment,
    boundToRun: false,
  });
}
