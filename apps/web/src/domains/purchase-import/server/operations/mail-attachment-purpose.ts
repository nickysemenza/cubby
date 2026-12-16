import type { ActorContext } from "@cubby/schemas/context";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";

import { stagePurchaseAttachment } from "~/domains/image/server/repo/image-storage";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import {
  decisionChoiceFitsContext,
  runDecisionChoices,
  type DecisionChoiceResult,
  type DecisionPort,
} from "~/server/ai/decision-model";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import { MAIL_ATTACHMENT_PURPOSE_FEATURE } from "~/server/ai/policy/features";
import type { AiRunContext } from "~/server/ai/usage";
import type { Database } from "~/server/db";
import { boundTransaction, getDb } from "~/server/db/helpers/core";
import { orderMailAttachment } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { htmlWasm } from "~/server/wasm-html";

import { productionOrderMailAttachmentStorage } from "../repo/gmail/attachment-storage";

type AttachmentEvidence = Pick<
  typeof orderMailAttachment.$inferSelect,
  "filename" | "mimeType" | "checksum"
>;

export const attachmentEvidenceFingerprint = (attachment: AttachmentEvidence) =>
  JSON.stringify({
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    checksum: attachment.checksum,
  });

function attachmentPrompts(
  mail: Pick<RetainedMail, "sender" | "subject" | "content" | "rawChecksum">,
  attachments: readonly AttachmentEvidence[],
) {
  const html = mail.content.bodyHtml
    ? htmlWasm.compact_email_html(mail.content.bodyHtml)
    : null;
  return attachments.map((attachment) =>
    MAIL_ATTACHMENT_PURPOSE_FEATURE.prompt(
      JSON.stringify({
        email: {
          sender: mail.sender,
          subject: mail.subject,
          checksum: mail.rawChecksum,
          bodyText: mail.content.bodyText,
          htmlText: html?.text ?? null,
          htmlComplete: !html?.truncated,
        },
        attachment,
      }),
    ),
  );
}

const promotesDocument = (result: DecisionChoiceResult) =>
  result.confidence === "high" &&
  MAIL_ATTACHMENT_PURPOSE_FEATURE.choices[result.selectedIndex ?? -1] ===
    "purchase_document";

/** Share email preparation and cache/model admission without changing attachment evidence. */
async function shouldPromoteMailAttachments(
  mail: Pick<RetainedMail, "sender" | "subject" | "content" | "rawChecksum">,
  attachments: readonly AttachmentEvidence[],
  usage: AiRunContext,
  port?: DecisionPort,
) {
  if (!attachments.length) return [];
  const prompts = attachmentPrompts(mail, attachments);
  const eligible = prompts.flatMap((prompt, index) =>
    decisionChoiceFitsContext(prompt) ? [{ prompt, index }] : [],
  );
  const results = await runDecisionChoices(
    eligible.map(({ prompt }) => ({
      ...prompt,
      feature: MAIL_ATTACHMENT_PURPOSE_FEATURE,
      usage,
      port,
    })),
  );
  const promotions = attachments.map(() => false);
  eligible.forEach(({ index }, position) => {
    promotions[index] = promotesDocument(results[position]!);
  });
  return promotions;
}

/** Inference runs before the linking transaction; publication rechecks the exact evidence snapshot. */
export async function prepareMailAttachmentDecisions(
  db: Database,
  mail: RetainedMail,
  actor: ActorContext,
  port?: DecisionPort,
) {
  if (boundTransaction(db))
    throw new Error(
      "Prepare retained attachments before opening the write transaction",
    );
  const rows = await getDb(db)
    .select()
    .from(orderMailAttachment)
    .where(eq(orderMailAttachment.orderMailId, mail.id));
  const decisions = new Map<
    string,
    {
      fingerprint: string;
      promote: boolean;
      upload?: {
        sourceKey: string;
        reserved: Awaited<ReturnType<typeof stagePurchaseAttachment>>;
      };
    }
  >();
  const eligible = rows.filter(
    (attachment) => attachment.imageId || attachment.pendingObjectKey,
  );
  const promoted = new Map<string, boolean>();
  if (eligible.length) {
    const usage: AiRunContext = {
      db,
      ...aiCallOwner(actor),
      operation: "mail-attachment-purpose",
    };
    const results = await shouldPromoteMailAttachments(
      mail,
      eligible.map((attachment) => ({
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        checksum: attachment.checksum,
      })),
      usage,
      port,
    );
    eligible.forEach((attachment, index) =>
      promoted.set(attachment.id, results[index]!),
    );
  }
  for (const attachment of rows) {
    const promote = promoted.get(attachment.id) ?? false;
    const sourceKey = attachment.pendingObjectKey;
    let upload;
    if (promote && sourceKey && !attachment.imageId) {
      const bytes = await productionOrderMailAttachmentStorage.get(sourceKey);
      if ((await sha256Hex(bytes)) !== attachment.checksum)
        throw createAppError(
          "MAIL_EVIDENCE_STALE",
          "Retained attachment bytes changed before publication.",
        );
      upload = {
        sourceKey,
        reserved: await stagePurchaseAttachment(db, {
          bytes,
          filename: attachment.filename,
          contentType: attachment.mimeType,
        }),
      };
    }
    decisions.set(attachment.id, {
      fingerprint: attachmentEvidenceFingerprint(attachment),
      promote,
      upload,
    });
  }
  return {
    mailChecksum: mail.rawChecksum,
    decisions,
  };
}

export type PreparedMailAttachmentDecisions = Awaited<
  ReturnType<typeof prepareMailAttachmentDecisions>
>;
