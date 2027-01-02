import type { ActorContext } from "@cubby/schemas/context";
import {
  correctEmailRelevanceInput,
  correctEmailRelevanceOut,
  type CorrectEmailRelevanceInput,
  type CorrectEmailRelevanceOut,
} from "@cubby/schemas/email-actions";
import type { EmailOriginalCapture } from "@cubby/schemas/email-observations";
import {
  MAIL_ATTACHMENT_MAX_BYTES,
  MAILBOX_RESEARCH_VERSION,
} from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq } from "drizzle-orm";

import { writeUnreconciledEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import {
  lockMailAttachmentUpload,
  discardMailAttachmentUpload,
  discardMailContentUpload,
} from "~/domains/mail/server/repo/mail-attachment-uploads";
import { productionOrderMailContentStorage } from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  assertEmailEvidenceScope,
  withEmailEvidenceWrite,
  type EmailEvidenceWriteScope,
} from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import { originalChecksum } from "~/domains/purchase-import/server/repo/gmail/checksum";
import { normalizeMessage } from "~/domains/purchase-import/server/repo/gmail/normalize";
import { captureGmailOriginal } from "~/domains/purchase-import/server/repo/gmail/original-capture";
import {
  GmailApiError,
  type GmailNormalizedMessage,
  type GmailProvider,
} from "~/domains/purchase-import/server/repo/gmail/types";
import { hasExcludedGmailLabel } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { encodeBase64 } from "~/lib/base64";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  getDb,
  withTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { email as emailTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import {
  deferClassificationRefresh,
  emailPublicationChanged,
} from "./admitted-source";
import { productionOrderMailAttachmentStorage } from "./attachment-storage";
import { lockMailboxMessagesInCanonicalOrder } from "./mailbox-message";
import {
  recordEmailClassificationObservation,
  recordEmailRetrievalFailure,
  snapshotStoredEmailPrediction,
} from "./observations";
import {
  prepareOrderMailContent,
  saveMailboxMetadata,
  upsertOrderMail,
  publishStagedOrderMailAttachment,
  reserveGmailAttachmentUploads,
  type PreparedOrderMailContent,
} from "./persistence";
import { gmailProviderForUser } from "./provider";
import {
  boundedAttachment,
  exactMemberEmail,
  excludedGmailOriginal,
  missingGmailOriginal,
} from "./real-time";

type OwnedEmail = typeof emailTable.$inferSelect;
async function correctionOwner(
  db: Database,
  input: CorrectEmailRelevanceInput,
  actor: ActorContext,
  lock?: "update",
) {
  requireMemberControl(actor);
  const [reference] = await getDb(db)
    .select()
    .from(emailTable)
    .where(
      and(
        eq(emailTable.shortcode, input.id),
        eq(emailTable.provider, "gmail"),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  if (!reference)
    throw createAppError(
      "EMAIL_NOT_FOUND",
      "No live Gmail Email matches this correction.",
    );
  const ownership = await exactMemberEmail(
    db,
    { mailboxId: reference.mailboxId, messageId: reference.messageId },
    actor,
    lock,
  );
  const { email } = ownership;
  if (email.id !== reference.id || email.checksum !== input.expectedChecksum)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email correction checksum or original identity changed; read the Email again.",
    );
  if (await deferClassificationRefresh(db, "classification_only", email))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Email correction refuses an admitted or ambiguous Run assignment; its original stays frozen until that Run settles it.",
    );
  return ownership;
}
async function observedRead<T>(
  db: Database,
  email: OwnedEmail,
  read: () => Promise<T>,
) {
  try {
    return await read();
  } catch (error) {
    await recordEmailRetrievalFailure(db, {
      ledgerPartyId: email.ledgerPartyId,
      mailboxId: email.mailboxId,
      messageId: email.messageId,
      httpStatus: error instanceof GmailApiError ? error.status : null,
      error: error instanceof Error ? error.message : String(error),
    });
    throw missingGmailOriginal(error);
  }
}
function validateCorrectionOriginal(normalized: GmailNormalizedMessage) {
  if (hasExcludedGmailLabel(normalized.mail.labelIds))
    throw excludedGmailOriginal("The Email correction original");
  const body = [normalized.mail.bodyText ?? "", normalized.mail.bodyHtml ?? ""];
  if (
    body.reduce(
      (sum, value) => sum + new TextEncoder().encode(value).byteLength,
      0,
    ) > MAIL_ATTACHMENT_MAX_BYTES
  )
    throw new Error(
      "Email correction original body exceeds the combined 3 MiB byte bound.",
    );
  if (
    normalized.attachments.reduce((sum, part) => sum + part.size, 0) >
    MAIL_ATTACHMENT_MAX_BYTES
  )
    throw new Error(
      "Email correction original attachments exceed the combined 3 MiB byte bound.",
    );
  if (!body.some((value) => value.trim()) && !normalized.attachments.length)
    throw new Error(
      "Email correction original has no available body or attachment bytes.",
    );
}
async function correctionAttachmentBytes(
  db: Database,
  email: OwnedEmail,
  provider: GmailProvider,
  normalized: GmailNormalizedMessage,
) {
  const bytes = new Map<string, string>();
  const originalPayloads = new Map<string, string>();
  let total = 0;
  for (const attachment of normalized.attachments) {
    const payload = attachment.dataBase64Url
      ? { data: attachment.dataBase64Url, size: attachment.size }
      : attachment.attachmentId
        ? await observedRead(db, email, () =>
            provider.getAttachment(email.messageId, attachment.attachmentId!),
          )
        : {};
    // Capture must inspect acquired encoding, not a normalized storage representation.
    if (attachment.attachmentId && payload.data !== undefined)
      originalPayloads.set(attachment.attachmentId, payload.data);
    const decoded = boundedAttachment(attachment, payload);
    if (!decoded.byteLength)
      throw new Error("Email correction attachment has no available bytes.");
    total += decoded.byteLength;
    if (total > MAIL_ATTACHMENT_MAX_BYTES)
      throw new Error(
        "Email correction attachments exceed the combined 3 MiB byte bound.",
      );
    bytes.set(attachment.sourceKey, encodeBase64(decoded));
  }
  return { bytes, originalPayloads };
}
export class EmailCorrectionCleanupError extends AggregateError {}

async function discardCorrectionKeys(
  db: Database,
  keys: Iterable<string>,
  contentKey: string | null = null,
) {
  const failures: unknown[] = [];
  // A root may be a single physical connection; each deletion retains its own
  // transaction lock until storage settles, before starting the next one.
  for (const key of keys) {
    try {
      await discardMailAttachmentUpload(
        db,
        key,
        productionOrderMailAttachmentStorage,
      );
    } catch (error) {
      failures.push(error);
    }
  }
  if (contentKey) {
    try {
      await discardMailContentUpload(
        db,
        contentKey,
        productionOrderMailContentStorage,
      );
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}
async function cleanNewCorrectionKeys(
  db: Database,
  created: Set<string>,
  error: Error,
  contentKey: string | null = null,
): Promise<never> {
  const failures = await discardCorrectionKeys(db, created, contentKey);
  if (failures.length) {
    const diagnostics = [error, ...failures]
      .map((value) => (value instanceof Error ? value.message : String(value)))
      .join("\n");
    throw new EmailCorrectionCleanupError([error, ...failures], diagnostics, {
      cause: error,
    });
  }
  throw error;
}

type PreparationDetails = {
  input: CorrectEmailRelevanceInput;
  actorUserId: ActorContext["userId"];
  connectedAccountId: string;
  email: OwnedEmail;
  normalized: GmailNormalizedMessage;
  checksum: string;
  originalCapture: EmailOriginalCapture;
  preparedContent: PreparedOrderMailContent;
  uploads: ReadonlyMap<string, { key: string; checksum: string }>;
};
const preparationDetails = new WeakMap<
  EmailRelevancePreparation,
  PreparationDetails
>();
class EmailRelevancePreparation {
  // Expose only an immutable identity; verified content never leaves this module.
  #emailId: OwnedEmail["id"];
  constructor(emailId: OwnedEmail["id"]) {
    this.#emailId = emailId;
    Object.freeze(this);
  }
  get emailId() {
    return this.#emailId;
  }
}
function verifiedPreparation(prepared: EmailRelevancePreparation) {
  const details = preparationDetails.get(prepared);
  if (!details)
    throw new Error("Email correction preparation authority does not match");
  return details;
}
export type PreparedEmailRelevanceCorrection = EmailRelevancePreparation;

function assertCorrectionIdentityUnchanged(
  current: OwnedEmail,
  currentAccountId: string,
  expected: OwnedEmail,
  expectedAccountId: string,
) {
  if (
    current.id !== expected.id ||
    currentAccountId !== expectedAccountId ||
    current.ledgerPartyId !== expected.ledgerPartyId ||
    current.mailboxId !== expected.mailboxId ||
    current.messageId !== expected.messageId
  )
    throw new Error(
      "Email correction original owner, connected account or mailbox identity changed during retrieval.",
    );
  // Unchanged bytes do not authorize replacing routing published after preparation.
  if (emailPublicationChanged(current, expected))
    throw new Error(
      "Email routing or source changed during correction preparation.",
    );
}

/** Provider/storage preparation must precede the caller's application transaction. */
export async function prepareEmailRelevanceCorrection(
  db: Database,
  rawInput: CorrectEmailRelevanceInput,
  actor: ActorContext,
): Promise<PreparedEmailRelevanceCorrection> {
  if (isTransaction(getDb(db)))
    throw new Error(
      "Email correction preparation requires a root database outside the application transaction",
    );
  const input = correctEmailRelevanceInput.parse(rawInput);
  const { email, connectedAccountId } = await correctionOwner(db, input, actor);
  const provider = await observedRead(db, email, () =>
    gmailProviderForUser(db, actor.userId, email.mailboxId),
  );
  const message = await observedRead(db, email, () =>
    provider.getMessage(email.messageId),
  );
  if (message.id !== email.messageId)
    throw new Error("Email correction provider original identity changed.");
  const normalized = normalizeMessage(email.mailboxId, message);
  validateCorrectionOriginal(normalized);
  const checksum = await originalChecksum(normalized);
  if (checksum !== input.reviewedChecksum)
    throw new Error(
      "Email correction original changed from the reviewed checksum proof.",
    );
  const { bytes, originalPayloads } = await correctionAttachmentBytes(
    db,
    email,
    provider,
    normalized,
  );
  const originalCapture = await captureGmailOriginal({
    ledgerPartyId: email.ledgerPartyId,
    mailboxId: email.mailboxId,
    messageId: email.messageId,
    message,
    attachmentPayloads: originalPayloads,
  });
  // Refuse changes already visible after retrieval before staging external bytes;
  // publication repeats this check under the domain's parent locks.
  const { email: current, connectedAccountId: currentAccountId } =
    await correctionOwner(db, input, actor);
  assertCorrectionIdentityUnchanged(
    current,
    currentAccountId,
    email,
    connectedAccountId,
  );
  const preparedContent = await prepareOrderMailContent(db, {
    ledgerPartyId: email.ledgerPartyId,
    mail: normalized.mail,
    originalChecksum: checksum,
    existingOrderMailId: email.orderMailId,
    storage: productionOrderMailContentStorage,
  });
  const contentKey =
    preparedContent.kind === "uploaded" ? preparedContent.key : null;
  let uploadKeys: ReadonlyMap<string, string> = new Map();
  const uploads = new Map<string, { key: string; checksum: string }>();
  try {
    uploadKeys = await reserveGmailAttachmentUploads(db, {
      orderMailId: email.orderMailId,
      attachments: normalized.attachments,
      payloads: bytes,
    });
    for (const attachment of normalized.attachments) {
      const key = uploadKeys.get(attachment.sourceKey);
      if (!key) continue;
      const encoded = bytes.get(attachment.sourceKey);
      if (!encoded)
        throw new Error("Prepared Email attachment has no verified bytes");
      const payload = Buffer.from(encoded, "base64");
      await withTransaction(db, async (tx) => {
        await lockMailAttachmentUpload(tx, key);
        await productionOrderMailAttachmentStorage.put(
          key,
          payload,
          attachment.mimeType,
        );
      });
      uploads.set(attachment.sourceKey, {
        key,
        checksum: await sha256Hex(payload),
      });
    }
    const prepared = new EmailRelevancePreparation(email.id);
    // Only this successful provider/storage preparation can register authority;
    // invoking the handle's reachable constructor grants none.
    preparationDetails.set(prepared, {
      input,
      actorUserId: actor.userId,
      connectedAccountId,
      email,
      normalized,
      checksum,
      originalCapture,
      preparedContent,
      uploads,
    });
    return prepared;
  } catch (error) {
    return cleanNewCorrectionKeys(
      db,
      new Set(uploadKeys.values()),
      error instanceof Error
        ? error
        : new Error(String(error), { cause: error }),
      contentKey,
    );
  }
}

/** Cleanup cannot remove adopted bytes, even after publication or an ambiguous commit. */
export async function discardPreparedEmailRelevanceCorrection(
  db: Database,
  prepared: PreparedEmailRelevanceCorrection,
) {
  const details = verifiedPreparation(prepared);
  const errors = await discardCorrectionKeys(
    db,
    [...details.uploads.values()].map(({ key }) => key),
    details.preparedContent.kind === "uploaded"
      ? details.preparedContent.key
      : null,
  );
  if (errors.length)
    throw new EmailCorrectionCleanupError(
      errors,
      "Prepared Email attachment cleanup failed",
      { cause: errors[0] },
    );
}

/** DB-only publication: the caller owns transaction isolation, receipt and retry. */
export async function publishPreparedEmailRelevanceCorrection(
  db: Database,
  prepared: PreparedEmailRelevanceCorrection,
  actor: ActorContext,
  scope: EmailEvidenceWriteScope,
): Promise<CorrectEmailRelevanceOut> {
  const tx = getDb(db);
  if (!isTransaction(tx))
    throw new Error(
      "Prepared Email correction publication requires a transaction",
    );
  assertEmailEvidenceScope(db, scope);
  const details = verifiedPreparation(prepared);
  if (details.actorUserId !== actor.userId)
    throw new Error("Email correction preparation authority does not match");
  const {
    input,
    email,
    connectedAccountId,
    normalized,
    checksum,
    originalCapture,
    preparedContent,
    uploads,
  } = details;
  // Canonical lock order: email-reconcile advisory lock FIRST, then
  // MailboxMessage SECOND, then Email row lock THIRD (matching compaction,
  // discovery, promotion, and reclassification admission).
  await advisoryXactLock(tx, "email-reconcile", email.id);
  await lockMailboxMessagesInCanonicalOrder(tx, [
    {
      ledgerPartyId: email.ledgerPartyId,
      provider: "gmail",
      mailboxId: email.mailboxId,
      messageId: email.messageId,
    },
  ]);
  const { email: current, connectedAccountId: currentAccountId } =
    await correctionOwner(db, input, actor, "update");
  assertCorrectionIdentityUnchanged(
    current,
    currentAccountId,
    email,
    connectedAccountId,
  );
  await snapshotStoredEmailPrediction(tx, current);
  await saveMailboxMetadata(db, {
    ledgerPartyId: current.ledgerPartyId,
    mail: normalized.mail,
    checksum,
    executionPolicy: current.executionPolicy ?? "classification_only",
  });
  const orderMailId = await upsertOrderMail(
    db,
    current.ledgerPartyId,
    normalized.mail,
    checksum,
    preparedContent,
    productionOrderMailContentStorage,
  );
  for (const { key } of [...uploads.values()].sort((left, right) =>
    left.key.localeCompare(right.key),
  ))
    await lockMailAttachmentUpload(db, key);
  for (const attachment of normalized.attachments) {
    const upload = uploads.get(attachment.sourceKey);
    await publishStagedOrderMailAttachment(db, {
      orderMailId,
      attachment,
      prepared: upload ? { kind: "uploaded", ...upload } : { kind: "retained" },
    });
  }
  await recordEmailClassificationObservation(
    db,
    {
      emailId: current.id,
      checksum,
      classification: input.classification,
      stage: "resolution",
      reason: input.reason,
      classificationVersion: MAILBOX_RESEARCH_VERSION,
    },
    actor,
    { originalCapture },
  );
  // Email retains its original checksum; the resolution owns reviewed bytes.
  await writeUnreconciledEmailStateWhere(
    tx,
    {
      contentClearedAt: null,
      updatedAt: new Date(),
    },
    eq(emailTable.id, current.id),
  );
  await reconcileEmail(db, current.id);
  return correctEmailRelevanceOut.parse({
    id: input.id,
    checksum: current.checksum,
    classification: input.classification,
    originalAvailable: true,
  });
}

export async function withEmailRelevancePreparation<T>(
  db: Database,
  prepared: PreparedEmailRelevanceCorrection,
  publish: (prepared: PreparedEmailRelevanceCorrection) => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await publish(prepared);
  } catch (error) {
    let cleanupError: unknown;
    try {
      await discardPreparedEmailRelevanceCorrection(db, prepared);
    } catch (cleanup) {
      cleanupError = cleanup;
    }
    if (cleanupError !== undefined) {
      throw new AggregateError(
        [error, cleanupError],
        "Email correction publication and cleanup failed",
        { cause: error },
      );
    }
    throw error;
  }
  await discardPreparedEmailRelevanceCorrection(db, prepared);
  return result;
}

/** Explicit member correction of reviewed evidence; never import admission. */
export async function correctEmailRelevance(
  db: Database,
  input: CorrectEmailRelevanceInput,
  actor: ActorContext,
): Promise<CorrectEmailRelevanceOut> {
  const prepared = await prepareEmailRelevanceCorrection(db, input, actor);
  return withEmailRelevancePreparation(db, prepared, (value) =>
    withEmailEvidenceWrite(db, (transactionDb, scope) =>
      publishPreparedEmailRelevanceCorrection(
        transactionDb,
        value,
        actor,
        scope,
      ),
    ),
  );
}
