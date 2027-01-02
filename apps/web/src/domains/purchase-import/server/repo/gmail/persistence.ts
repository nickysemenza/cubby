import type { EmailExecutionPolicy } from "@cubby/schemas/email-fields";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxCoverage,
  retainedMailContent,
  discoveryEmailReceipt,
  MAILBOX_RESEARCH_VERSION,
  type MailboxCoverage,
  type MailboxClassification,
  type MailboxClassificationStage,
  type EmailStatus,
} from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  arrayContains,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  ne,
  sql,
} from "drizzle-orm";

import { hasAcceptedEmailAssociation } from "~/domains/email/server/repo/email";
import { writeEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { clearMissingOriginalResearchForEmail } from "~/domains/email/server/repo/missing-original-disposition";
import {
  reserveMailAttachmentUpload,
  lockMailAttachmentUpload,
  finalizeMailAttachmentUpload,
  cleanupAbandonedMailAttachmentUploads,
  reserveMailContentUpload,
  lockMailContentUpload,
  finalizeMailContentUpload,
  discardMailContentUpload,
  cleanupAbandonedMailContentUploads,
} from "~/domains/mail/server/repo/mail-attachment-uploads";
import {
  compactOrderMailHeaders,
  hasRetainedMailBody,
  hasRetainedMailText,
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
  type OrderMailContentStorage,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  readRetainedMailIdentity,
  retainedMailJoin,
} from "~/domains/mail/server/repo/retained-mail";
import { withEmailEvidenceWrite } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import type {
  GmailOrderMail,
  GmailOrderMailAttachment,
  GmailOrderMailEvent,
} from "~/domains/purchase-import/server/repo/gmail/types";
import {
  assertMailSourceIdentityReady,
  HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
  mailSourceIdentityBlocked,
} from "~/domains/purchase-import/server/repo/mail-source-identity";
import { appendEmailIdentity } from "~/domains/purchase-money/server/repo/order-evidence";
import { describeErrorCauses } from "~/lib/error-diagnostics";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { account } from "~/server/db/auth.schema";
import {
  boundTransaction,
  databaseForTransaction,
  withTransaction,
  withTransactionDatabase,
  isTransaction,
  getDb,
  runAfterCommit,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  mailboxCursor,
  mailboxMessage,
  mailHandlingReceipt,
  email as emailTable,
  emailClassificationObservation,
  orderMail,
  orderMailAttachment,
  orderMailEvent,
  run,
} from "~/server/db/schema";
import { isHouseholdGateRefusal } from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { writeGoogleOAuthTokens } from "~/server/lib/google-oauth";
import { createLogger } from "~/server/observability/log";

import { deferClassificationRefresh } from "./admitted-source";
import {
  orderMailAttachmentKey,
  type OrderMailAttachmentStorage,
} from "./attachment-storage";
import {
  lockMailboxMessagesInCanonicalOrder,
  readExistingGmailMessageIds,
  readMailboxMessage,
  recordMailboxMessage,
} from "./mailbox-message";
import {
  gmailPublicationTransaction,
  joinGmailPublication,
} from "./publication-context";
import type { GmailAccountTokenRecord, GmailAccountTokenStore } from "./tokens";

export { readExistingGmailMessageIds, readMailboxMessage };

type GmailMailboxIdentity = {
  ledgerPartyId: string;
  mailboxId: string;
};

export const loadGmailCursor = async (
  db: Database,
  input: GmailMailboxIdentity & {
    provider?: string;
    /** Hold through the caller's checkpoint transaction before merging coverage. */
    lock?: true;
  },
): Promise<{
  historyId: string | null;
  coverage: MailboxCoverage | null;
  lastPolledAt: Date | null;
}> => {
  const query = getDb(db)
    .select({
      historyId: mailboxCursor.historyId,
      coverage: mailboxCursor.coverage,
      lastPolledAt: mailboxCursor.lastPolledAt,
    })
    .from(mailboxCursor)
    .where(mailboxWhere(input))
    .limit(1);
  const [row] = input.lock ? await query.for("update") : await query;
  return {
    historyId: row?.historyId ?? null,
    coverage: row?.coverage ? mailboxCoverage.parse(row.coverage) : null,
    lastPolledAt: row?.lastPolledAt ?? null,
  };
};

const mailboxWhere = (input: GmailMailboxIdentity & { provider?: string }) =>
  and(
    eq(
      mailboxCursor.ledgerPartyId,
      parseEntityId("ledgerParty", input.ledgerPartyId),
    ),
    eq(mailboxCursor.provider, input.provider ?? "gmail"),
    eq(mailboxCursor.mailboxId, input.mailboxId),
  );

/** Compare-and-swap the complete coverage, including page tokens, under its row lock. */
const log = createLogger("gmail-persistence");

export async function checkpointMailboxCoverage(
  db: Database,
  input: GmailMailboxIdentity & {
    from: MailboxCoverage | null;
    to: MailboxCoverage;
    /** False when only merging saved queries without contacting Gmail. */
    polled?: boolean;
  },
): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    await tx
      .insert(mailboxCursor)
      .values({
        ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
        provider: "gmail",
        mailboxId: input.mailboxId,
        historyId: null,
      })
      .onConflictDoNothing();
    const [current] = await tx
      .select({ coverage: mailboxCursor.coverage })
      .from(mailboxCursor)
      .where(mailboxWhere(input))
      .for("update")
      .limit(1);
    if (
      JSON.stringify(
        current?.coverage ? mailboxCoverage.parse(current.coverage) : null,
      ) !== JSON.stringify(input.from)
    )
      return false;
    await writeMailboxCoverage(tx, input, input.to, input.polled !== false);
    return true;
  });
}

/**
 * Derive coverage from the locked cursor, then write it under the same lock.
 * The callback runs synchronously after the lock is acquired.
 */
export async function updateLockedGmailCoverage(
  db: Database,
  identity: GmailMailboxIdentity,
  advance: (coverage: MailboxCoverage) => MailboxCoverage | null,
): Promise<boolean> {
  const tx = boundTransaction(db);
  if (!tx)
    throw new Error("Updating locked Gmail coverage requires a transaction");
  const { coverage } = await loadGmailCursor(db, { ...identity, lock: true });
  if (!coverage) return false;
  const next = advance(coverage);
  if (!next) return false;
  await writeMailboxCoverage(tx, identity, next);
  return true;
}

function writeMailboxCoverage(
  tx: DrizzleTransaction,
  identity: GmailMailboxIdentity,
  coverage: MailboxCoverage,
  polled = true,
) {
  return tx
    .update(mailboxCursor)
    .set({
      coverage,
      historyId: coverage.history.historyId,
      ...(polled ? { lastPolledAt: new Date() } : {}),
      updatedAt: new Date(),
    })
    .where(mailboxWhere(identity));
}

const messageWhere = (input: {
  ledgerPartyId: string;
  mailboxId: string;
  messageId: string;
}) =>
  and(
    eq(
      emailTable.ledgerPartyId,
      parseEntityId("ledgerParty", input.ledgerPartyId),
    ),
    eq(emailTable.provider, "gmail"),
    eq(emailTable.mailboxId, input.mailboxId),
    eq(emailTable.messageId, input.messageId),
  );
async function runInMailEvidenceWrite<T>(
  db: Database,
  work: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> {
  if (
    gmailPublicationTransaction(db) ||
    boundTransaction(db) ||
    isTransaction(db)
  ) {
    return joinGmailPublication(db, work);
  }
  return withEmailEvidenceWrite(db, (transactionDb) => {
    const tx = boundTransaction(transactionDb);
    if (!tx) throw new Error("Email evidence scope has no open transaction");
    return work(tx);
  });
}

/**
 * Atomically promote a canonical `MailboxMessage` (whether unpromoted or
 * previously compacted) into a live `Email` entity and link `MailboxMessage.emailId`
 * in the same transaction, preserving recorded header/checksum provenance.
 *
 * Canonical lock order (shared with `compactOldUnrelatedEmails` and `reconcileEmail`):
 * 1. `withEmailEvidenceWrite` (`"mail"` lane)
 * 2. `advisoryXactLock("email-reconcile", emailId)` when an existing Email is present
 * 3. `"MailboxMessage"` row locked in canonical `(ledgerPartyId, provider, mailboxId, messageId)` order
 * 4. `"Email"` row locked in `id` order
 */
type PromoteMailboxMessageInput = {
  ledgerPartyId: string;
  mailboxId: string;
  messageId: string;
  provider?: string;
  checksum?: string;
  sender?: string | null;
  subject?: string | null;
  receivedAt?: Date | null;
  threadId?: string | null;
  historyId?: string | null;
  labelIds?: readonly string[];
  executionPolicy?: EmailExecutionPolicy;
  searchOrigin?: "discovery" | "member_search" | null;
  searchExpiresAt?: Date | null;
  classification?: MailboxClassification;
  classificationStage?: MailboxClassificationStage;
  classificationReason?: string | null;
  classificationVersion?: string | null;
  status?: EmailStatus;
  orderMailId?: string | null;
};

async function promoteLockedMailboxMessageToEmail(
  tx: DrizzleTransaction,
  input: PromoteMailboxMessageInput,
  existingIdentity: typeof mailboxMessage.$inferSelect | undefined,
  lockedEmail: typeof emailTable.$inferSelect | undefined,
): Promise<{
  email: typeof emailTable.$inferSelect;
  mailboxMessage: typeof mailboxMessage.$inferSelect;
  created: boolean;
}> {
  const provider = input.provider ?? "gmail";
  const partyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  const emailMatchWhere = and(
    eq(emailTable.ledgerPartyId, partyId),
    eq(emailTable.provider, provider),
    eq(emailTable.mailboxId, input.mailboxId),
    eq(emailTable.messageId, input.messageId),
  );
  const resolvedChecksum =
    input.checksum ?? existingIdentity?.checksum ?? "promoted";
  const resolvedSender =
    input.sender !== undefined
      ? input.sender
      : (existingIdentity?.senderAddress ?? null);
  const resolvedSubject =
    input.subject !== undefined
      ? input.subject
      : (existingIdentity?.subject ?? null);
  const resolvedReceivedAt =
    input.receivedAt !== undefined
      ? input.receivedAt
      : (existingIdentity?.internalDate ?? null);
  const resolvedThreadId =
    input.threadId !== undefined
      ? input.threadId
      : (existingIdentity?.threadId ?? null);
  const resolvedStatus: EmailStatus =
    input.status ??
    (input.classification === "unrelated" ? "completed" : "pending");
  const { row, created } = lockedEmail
    ? { row: lockedEmail, created: false }
    : await appendEmailIdentity(databaseForTransaction(tx), {
        where: emailMatchWhere,
        values: () => ({
          ledgerPartyId: partyId,
          provider,
          mailboxId: input.mailboxId,
          messageId: input.messageId,
          checksum: resolvedChecksum,
          sender: resolvedSender,
          subject: resolvedSubject,
          receivedAt: resolvedReceivedAt,
          threadId: resolvedThreadId,
          historyId: input.historyId ?? null,
          ...(input.labelIds ? { labelIds: [...input.labelIds] } : {}),
          ...(input.executionPolicy
            ? { executionPolicy: input.executionPolicy }
            : {}),
          ...(input.searchOrigin !== undefined
            ? { searchOrigin: input.searchOrigin }
            : {}),
          ...(input.searchExpiresAt !== undefined
            ? { searchExpiresAt: input.searchExpiresAt }
            : {}),
          status: resolvedStatus,
          ...(input.orderMailId !== undefined
            ? { orderMailId: input.orderMailId }
            : {}),
        }),
      });
  const stateUpdates: Partial<typeof emailTable.$inferInsert> = {
    ...(input.classification !== undefined
      ? { classification: input.classification }
      : {}),
    ...(input.classificationStage !== undefined
      ? { classificationStage: input.classificationStage }
      : {}),
    ...(input.classificationReason !== undefined
      ? { classificationReason: input.classificationReason }
      : {}),
    ...(input.classificationVersion !== undefined
      ? { classificationVersion: input.classificationVersion }
      : input.classification !== undefined
        ? { classificationVersion: MAILBOX_RESEARCH_VERSION }
        : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.orderMailId !== undefined
      ? { orderMailId: input.orderMailId }
      : {}),
    ...(input.executionPolicy !== undefined
      ? { executionPolicy: input.executionPolicy }
      : {}),
    ...(!created && input.historyId !== undefined
      ? { historyId: input.historyId }
      : {}),
    ...(!created && input.labelIds !== undefined
      ? { labelIds: [...input.labelIds] }
      : {}),
    ...(!created && input.searchOrigin !== undefined
      ? { searchOrigin: input.searchOrigin }
      : {}),
    ...(!created && input.searchExpiresAt !== undefined
      ? { searchExpiresAt: input.searchExpiresAt }
      : {}),
  };
  if (Object.keys(stateUpdates).length > 0) {
    await writeEmailStateWhere(tx, stateUpdates, eq(emailTable.id, row.id));
  }
  const [freshEmail] = await tx
    .select()
    .from(emailTable)
    .where(eq(emailTable.id, row.id))
    .limit(1);
  const finalEmail = freshEmail ?? row;
  const identityRow = await recordMailboxMessage(tx, {
    ledgerPartyId: input.ledgerPartyId,
    provider,
    mailboxId: input.mailboxId,
    messageId: input.messageId,
    threadId: finalEmail.threadId,
    internalDate: finalEmail.receivedAt,
    senderAddress: finalEmail.sender,
    subject: finalEmail.subject,
    classification:
      input.classification ??
      finalEmail.classification ??
      existingIdentity?.classification ??
      null,
    classificationVersion:
      input.classificationVersion ??
      finalEmail.classificationVersion ??
      existingIdentity?.classificationVersion ??
      null,
    checksum: finalEmail.checksum,
    emailId: finalEmail.id,
    compactedAt: null,
  });
  await recordChange(tx, { kind: "source", categories: ["email"] });
  return { email: finalEmail, mailboxMessage: identityRow, created };
}

export async function promoteMailboxMessageToEmail(
  db: Database,
  input: PromoteMailboxMessageInput,
): Promise<{
  email: typeof emailTable.$inferSelect;
  mailboxMessage: typeof mailboxMessage.$inferSelect;
  created: boolean;
}> {
  const provider = input.provider ?? "gmail";
  const partyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  const emailMatchWhere = and(
    eq(emailTable.ledgerPartyId, partyId),
    eq(emailTable.provider, provider),
    eq(emailTable.mailboxId, input.mailboxId),
    eq(emailTable.messageId, input.messageId),
  );
  return runInMailEvidenceWrite(db, async (tx) => {
    // Level 1: if an Email row already exists, take the email-reconcile lock
    // before locking MailboxMessage / Email to match reconcileEmail & compaction.
    const [preExistingEmail] = await tx
      .select({ id: emailTable.id })
      .from(emailTable)
      .where(emailMatchWhere)
      .limit(1);
    if (preExistingEmail) {
      await advisoryXactLock(tx, "email-reconcile", preExistingEmail.id);
    }

    // Level 2: lock MailboxMessage FIRST in canonical key order.
    const [existingIdentity] = await lockMailboxMessagesInCanonicalOrder(tx, [
      {
        ledgerPartyId: input.ledgerPartyId,
        provider,
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      },
    ]);

    // Level 3: lock existing Email SECOND in id order.
    const [lockedEmail] = await tx
      .select()
      .from(emailTable)
      .where(emailMatchWhere)
      .orderBy(asc(emailTable.id))
      .for("update")
      .limit(1);

    return promoteLockedMailboxMessageToEmail(
      tx,
      input,
      existingIdentity,
      lockedEmail,
    );
  });
}

export async function readEmail(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; messageId: string },
) {
  const [row] = await getDb(db)
    .select()
    .from(emailTable)
    .where(messageWhere(input))
    .limit(1);
  return row ?? null;
}

/** Reuse this Run's applied decision while its exact source is still current. */
export async function readDiscoveryPublishedOriginal(
  db: Database,
  input: Parameters<typeof readEmail>[1] & { runId: RunId; checksum: string },
) {
  const [original] = await getDb(db)
    .select({ orderMailId: orderMail.id })
    .from(emailTable)
    .leftJoin(
      orderMail,
      and(
        retainedMailJoin,
        notDeleted(orderMail),
        eq(orderMail.rawChecksum, input.checksum),
      ),
    )
    .innerJoin(
      emailClassificationObservation,
      and(
        eq(emailClassificationObservation.emailId, emailTable.id),
        eq(emailClassificationObservation.runId, input.runId),
        eq(emailClassificationObservation.checksum, input.checksum),
        eq(emailClassificationObservation.application, "applied"),
      ),
    )
    .where(
      and(
        messageWhere(input),
        notDeleted(emailTable),
        ne(emailTable.status, "deleted"),
        ne(emailTable.status, "excluded"),
        or(
          and(
            isNull(emailTable.orderMailId),
            eq(emailTable.status, "completed"),
            eq(emailTable.checksum, input.checksum),
            eq(emailClassificationObservation.classification, "unrelated"),
          ),
          and(
            isNotNull(orderMail.id),
            ne(emailClassificationObservation.classification, "unrelated"),
            isNull(emailTable.contentClearedAt),
          ),
        ),
      ),
    )
    .limit(1);
  return original ?? null;
}

/** A provider removal already recorded by another delivery of this Run. */
export async function hasDiscoveryRemoval(
  db: Database,
  input: Parameters<typeof readEmail>[1] & {
    runId: RunId;
    status: "deleted" | "excluded";
  },
) {
  const [receipt] = await getDb(db)
    .select({ id: mailHandlingReceipt.id })
    .from(emailTable)
    .innerJoin(
      mailHandlingReceipt,
      and(
        eq(mailHandlingReceipt.emailId, emailTable.id),
        eq(mailHandlingReceipt.runId, input.runId),
        sql`${mailHandlingReceipt.receipt}->>'outcome' = ${discoveryEmailReceipt.shape.outcome.enum.removed}`,
        sql`${mailHandlingReceipt.receipt}->>'sourceChecksum' IS NOT DISTINCT FROM ${emailTable.checksum}`,
      ),
    )
    .where(
      and(
        messageWhere(input),
        notDeleted(emailTable),
        eq(emailTable.status, input.status),
      ),
    )
    .limit(1);
  return Boolean(receipt);
}

export async function saveEmail(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageId: string;
    checksum: string;
    classification: MailboxClassification;
    classificationStage?: MailboxClassificationStage;
    classificationReason?: string;
    status: EmailStatus;
    orderMailId?: string | null;
  },
) {
  // Gmail message identity names one immutable observation. Re-fetch differences
  // do not replace its checksum; retained originals and classification observations
  // carry their own exact-content checksums.
  // The publication's observation owns classification. Routing updates only
  // status and retained-content identity; it must not append a second verdict
  // without the original call's source and request proof.
  const fields = {
    status: input.status,
    orderMailId: input.orderMailId,
  };
  return joinGmailPublication(db, async (tx) => {
    await lockMailboxMessagesInCanonicalOrder(tx, [
      {
        ledgerPartyId: input.ledgerPartyId,
        provider: "gmail",
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      },
    ]);
    const { row, created } = await appendEmailIdentity(
      databaseForTransaction(tx),
      {
        where: messageWhere(input),
        values: () => ({
          ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
          mailboxId: input.mailboxId,
          provider: "gmail",
          messageId: input.messageId,
          checksum: input.checksum,
          ...fields,
        }),
      },
    );
    await recordChange(tx, { kind: "source", categories: ["email"] });
    const preservedHistorical =
      row.classificationVersion === HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION;
    await recordMailboxMessage(tx, {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageId: input.messageId,
      threadId: row.threadId,
      internalDate: row.receivedAt,
      senderAddress: row.sender,
      subject: row.subject,
      classification: preservedHistorical
        ? row.classification
        : input.classification,
      classificationVersion: preservedHistorical
        ? row.classificationVersion
        : MAILBOX_RESEARCH_VERSION,
      checksum: row.checksum,
      emailId: row.id,
      compactedAt: null,
    });
    if (created) return row;
    // Re-observing unchanged content never reopens a settled Email or reads as
    // an edit: its import outcome still holds, and its holder still owns it.
    const unchanged =
      row.checksum === input.checksum &&
      row.classification === input.classification &&
      row.classificationStage === (input.classificationStage ?? null) &&
      row.classificationReason === (input.classificationReason ?? null) &&
      row.classificationVersion === MAILBOX_RESEARCH_VERSION &&
      (fields.orderMailId === undefined ||
        row.orderMailId === fields.orderMailId);
    const keepsSettlement =
      unchanged &&
      input.status === "pending" &&
      (row.status === "unsettled" || row.status === "completed");
    const status = keepsSettlement ? row.status : fields.status;
    if (
      input.classification === "related" &&
      status === "pending" &&
      fields.orderMailId
    )
      await clearMissingOriginalResearchForEmail(
        databaseForTransaction(tx),
        row.id,
      );
    // Routine routing and provider removal cannot resolve historical ownership.
    const updatedAt =
      unchanged && status === row.status ? undefined : new Date();
    await writeEmailStateWhere(
      tx,
      {
        ...fields,
        status,
        updatedAt,
      },
      and(
        eq(emailTable.id, row.id),
        or(
          isNull(emailTable.classificationVersion),
          ne(
            emailTable.classificationVersion,
            HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
          ),
        ),
      ),
    );
    return row.classificationVersion === HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION
      ? row
      : {
          ...row,
          status,
          ...(fields.orderMailId !== undefined
            ? { orderMailId: fields.orderMailId }
            : {}),
          updatedAt: updatedAt ?? row.updatedAt,
        };
  });
}

/** A provider removal is a status observation, never a replacement classification or checksum. */
export async function markEmailRemoved(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageId: string;
    status: "deleted" | "excluded";
  },
) {
  await runInMailEvidenceWrite(db, async (tx) => {
    const now = new Date();
    // Canonical lock order: MailboxMessage FIRST, then Email SECOND.
    const [existingIdentity] = await lockMailboxMessagesInCanonicalOrder(tx, [
      {
        ledgerPartyId: input.ledgerPartyId,
        provider: "gmail",
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      },
    ]);
    const [existingEmail] = await tx
      .select()
      .from(emailTable)
      .where(messageWhere(input))
      .orderBy(asc(emailTable.id))
      .for("update")
      .limit(1);

    // Identity-only MailboxMessage (unpromoted or compacted): record
    // providerRemovedAt directly on MailboxMessage without creating a
    // replacement Email or overwriting canonical checksum provenance.
    if (!existingEmail && existingIdentity) {
      await tx
        .update(mailboxMessage)
        .set({
          providerRemovedAt: sql`COALESCE(${mailboxMessage.providerRemovedAt}, ${now})`,
          lastSeenAt: now,
        })
        .where(eq(mailboxMessage.id, existingIdentity.id));
      return;
    }

    const { row } = existingEmail
      ? { row: existingEmail }
      : await appendEmailIdentity(databaseForTransaction(tx), {
          where: messageWhere(input),
          values: () => ({
            ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
            provider: "gmail",
            mailboxId: input.mailboxId,
            messageId: input.messageId,
            checksum: input.status,
            status: input.status,
          }),
        });
    await recordChange(tx, { kind: "source", categories: ["email"] });
    await recordMailboxMessage(tx, {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageId: input.messageId,
      threadId: row.threadId,
      internalDate: row.receivedAt,
      senderAddress: row.sender,
      subject: row.subject,
      checksum: row.checksum,
      emailId: row.id,
      compactedAt: null,
      providerRemovedAt: now,
    });
    if (
      row.classificationVersion === HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION ||
      row.status === input.status
    )
      return;
    await tx
      .update(emailTable)
      .set({ status: input.status })
      .where(eq(emailTable.id, row.id));
  });
}

/** Headers survive content disposal; only an explicit member search renews its cache. */
export async function saveMailboxMetadata(
  db: Database,
  input: {
    ledgerPartyId: string;
    mail: GmailOrderMail;
    checksum: string;
    executionPolicy: EmailExecutionPolicy;
    memberSearch?: boolean;
  },
) {
  const identity = {
    ledgerPartyId: input.ledgerPartyId,
    mailboxId: input.mail.mailboxId,
    messageId: input.mail.messageId,
  };
  return joinGmailPublication(db, async (tx) => {
    const [existingIdentity] = await lockMailboxMessagesInCanonicalOrder(tx, [
      { ...identity, provider: "gmail" },
    ]);
    const [existingEmail] = await tx
      .select()
      .from(emailTable)
      .where(messageWhere(identity))
      .orderBy(asc(emailTable.id))
      .for("update")
      .limit(1);

    // Promote an identity-only (unpromoted or compacted) MailboxMessage through
    // the canonical atomic promotion path while keeping the already-held
    // MailboxMessage -> Email locks (never re-acquiring email-reconcile after).
    if (
      !existingEmail &&
      existingIdentity &&
      existingIdentity.emailId === null
    ) {
      const promoted = await promoteLockedMailboxMessageToEmail(
        tx,
        {
          ledgerPartyId: input.ledgerPartyId,
          mailboxId: identity.mailboxId,
          messageId: identity.messageId,
          checksum: input.checksum,
          sender:
            input.mail.headers.from?.trim() ||
            existingIdentity.senderAddress ||
            null,
          subject:
            input.mail.headers.subject?.trim() ||
            existingIdentity.subject ||
            null,
          receivedAt:
            dateFromInternalDate(input.mail.internalDate) ??
            existingIdentity.internalDate ??
            null,
          threadId: input.mail.threadId ?? existingIdentity.threadId ?? null,
          historyId: input.mail.historyId ?? null,
          labelIds: [...input.mail.labelIds],
          executionPolicy: input.executionPolicy,
          searchOrigin: input.memberSearch ? "member_search" : "discovery",
          searchExpiresAt: input.memberSearch
            ? new Date(Date.now() + 7 * 86_400_000)
            : null,
          status: "pending",
        },
        existingIdentity,
        undefined,
      );
      return promoted.email;
    }

    const { row, created } = existingEmail
      ? { row: existingEmail, created: false }
      : await appendEmailIdentity(databaseForTransaction(tx), {
          where: messageWhere(identity),
          values: () =>
            ({
              ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
              provider: "gmail",
              mailboxId: identity.mailboxId,
              messageId: identity.messageId,
              checksum: input.checksum,
              sender: input.mail.headers.from?.trim() || null,
              subject: input.mail.headers.subject?.trim() || null,
              receivedAt: dateFromInternalDate(input.mail.internalDate),
              threadId: input.mail.threadId ?? null,
              labelIds: [...input.mail.labelIds],
              status: "pending",
            }) satisfies Omit<typeof emailTable.$inferInsert, "shortcode">,
        });
    // Keep the first observed headers, including absent headers, on re-fetch.
    const fields = mailboxMetadataFields(input, row);
    const labelsChanged =
      fields.labelIds.length !== (row.labelIds?.length ?? -1) ||
      fields.labelIds.some((label, index) => label !== row.labelIds?.[index]);
    const changed =
      labelsChanged ||
      (["historyId", "executionPolicy", "searchOrigin"] as const).some(
        (key) => fields[key] !== row[key],
      ) ||
      fields.searchExpiresAt?.getTime() !== row.searchExpiresAt?.getTime();
    const nextUpdatedAt = changed ? new Date() : row.updatedAt;
    if (changed)
      await writeEmailStateWhere(
        tx,
        { ...fields, updatedAt: nextUpdatedAt },
        eq(emailTable.id, row.id),
      );
    await recordMailboxMessage(tx, {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: identity.mailboxId,
      messageId: identity.messageId,
      threadId: row.threadId,
      internalDate: row.receivedAt,
      senderAddress: row.sender,
      subject: row.subject,
      checksum: row.checksum,
      emailId: row.id,
      compactedAt: null,
    });
    // A metadata replay saves no source.
    if (created || changed)
      await recordChange(tx, { kind: "source", categories: ["email"] });
    return changed ? { ...row, ...fields, updatedAt: nextUpdatedAt } : row;
  });
}

function mailboxMetadataFields(
  input: Parameters<typeof saveMailboxMetadata>[1],
  row: typeof emailTable.$inferSelect,
) {
  return {
    historyId: input.mail.historyId ?? row.historyId,
    labelIds: [...input.mail.labelIds],
    executionPolicy: input.executionPolicy,
    searchOrigin: input.memberSearch
      ? ("member_search" as const)
      : (row.searchOrigin ?? ("discovery" as const)),
    searchExpiresAt: input.memberSearch
      ? new Date(Date.now() + 7 * 86_400_000)
      : row.searchExpiresAt,
  };
}

/** Read-only protection pre-check so maintenance skips protected originals without taking the mail write gate. */
async function isUnrelatedOriginalProtected(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; messageId: string },
): Promise<boolean> {
  const [original] = await readRetainedMailIdentity(db, {
    ledgerPartyIds: [parseEntityId("ledgerParty", input.ledgerPartyId)],
    provider: "gmail",
    mailboxId: input.mailboxId,
    messageId: input.messageId,
  });
  if (original && (await mailSourceIdentityBlocked(getDb(db), original)))
    return true;
  return hasAcceptedEmailAssociation(db, input);
}

type OriginalDisposalIdentity = {
  ledgerPartyId: string;
  mailboxId: string;
  messageId: string;
  expectedOriginal?: { orderMailId: string; checksum: string };
};

/** Content disposal keeps identity, checksums and history; accepted evidence remains protected. */
export async function clearUnrelatedOriginal(
  db: Database,
  input: OriginalDisposalIdentity,
  storage: OrderMailAttachmentStorage,
  contentStorage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<{ orderMailId: string; checksum: string } | null> {
  const result = await disposeOriginal(db, input, storage, contentStorage);
  return result === "skipped" || result === "cleared" ? null : result;
}

async function disposeOriginal(
  db: Database,
  input: OriginalDisposalIdentity,
  storage: OrderMailAttachmentStorage,
  contentStorage: OrderMailContentStorage,
  maintenance?: { id: string; orderMailId: string },
  clearedAt = new Date(),
): Promise<{ orderMailId: string; checksum: string } | "cleared" | "skipped"> {
  return joinGmailPublication(db, async (tx) => {
    // Lock Email before OrderMail to match upsertOrderMail and avoid ABBA deadlocks.
    const [email] = await tx
      .select({
        id: emailTable.id,
        orderMailId: emailTable.orderMailId,
        checksum: emailTable.checksum,
        classification: emailTable.classification,
        status: emailTable.status,
        contentClearedAt: emailTable.contentClearedAt,
      })
      .from(emailTable)
      .where(and(messageWhere(input), notDeleted(emailTable)))
      .for("update")
      .limit(1);
    if (!email) return "skipped";
    const expected = input.expectedOriginal;
    if (
      (maintenance || expected) &&
      (email.classification !== "unrelated" || email.contentClearedAt)
    )
      return "skipped";
    if (
      maintenance &&
      (email.id !== maintenance.id ||
        email.orderMailId !== maintenance.orderMailId)
    )
      return "skipped";
    if (
      expected &&
      (email.status !== "completed" ||
        email.orderMailId !== expected.orderMailId ||
        email.checksum !== expected.checksum)
    )
      return "skipped";
    const [original] = await readRetainedMailIdentity(
      tx,
      {
        ledgerPartyIds: [parseEntityId("ledgerParty", input.ledgerPartyId)],
        provider: "gmail",
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      },
      "update",
    );
    if (
      !original ||
      (maintenance && original.id !== maintenance.orderMailId) ||
      (expected &&
        (original.id !== expected.orderMailId ||
          original.rawChecksum !== expected.checksum))
    )
      return "skipped";
    const protectedOriginal = {
      orderMailId: original.id,
      checksum: original.rawChecksum,
    };
    if (await mailSourceIdentityBlocked(tx, original)) return protectedOriginal;
    if (await hasAcceptedEmailAssociation(tx, input)) return protectedOriginal;
    const attachments = await tx
      .select({
        id: orderMailAttachment.id,
        key: orderMailAttachment.pendingObjectKey,
        imageId: orderMailAttachment.imageId,
      })
      .from(orderMailAttachment)
      .where(eq(orderMailAttachment.orderMailId, original.id))
      .orderBy(asc(orderMailAttachment.id))
      .for("update");
    for (const attachment of attachments)
      if (attachment.key && !attachment.imageId) {
        const key = attachment.key;
        await tx
          .update(orderMailAttachment)
          .set({
            pendingObjectKey: null,
            pendingDeleteKeys: sql`array_append(${orderMailAttachment.pendingDeleteKeys}, ${key})`,
          })
          .where(eq(orderMailAttachment.id, attachment.id));
        await runAfterCommit(databaseForTransaction(tx), async (committedDb) =>
          deleteRetiredAttachmentKey(committedDb, storage, {
            id: attachment.id,
            key,
          }),
        );
      }
    const retiredContentKey = original.contentObjectKey;
    await tx
      .update(orderMail)
      .set({
        contentObjectKey: null,
        hasRetainedText: false,
        hasRetainedBody: false,
        ...(retiredContentKey
          ? {
              pendingDeleteKeys: sql`array_append(${orderMail.pendingDeleteKeys}, ${retiredContentKey})`,
            }
          : {}),
      })
      .where(eq(orderMail.id, original.id));
    if (retiredContentKey) {
      await runAfterCommit(databaseForTransaction(tx), async (committedDb) =>
        deleteRetiredContentKey(committedDb, contentStorage, {
          id: original.id,
          key: retiredContentKey,
        }),
      );
    }
    await tx
      .update(emailTable)
      .set({ contentClearedAt: clearedAt })
      .where(eq(emailTable.id, email.id));
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return "cleared";
  });
}

/** Only a durable pending key that is no longer live may be deleted. */
async function deleteRetiredUpload(
  storage: Pick<OrderMailContentStorage, "delete">,
  key: string,
  pending: { key: string | null } | undefined,
  clearReceipt: () => PromiseLike<unknown>,
) {
  if (!pending || pending.key === key) return;
  await storage.delete(key);
  await clearReceipt();
}

/** Only the exact retired content upload is disposable; its durable receipt survives errors/crashes. */
export async function deleteRetiredContentKey(
  db: Database,
  storage: Pick<OrderMailContentStorage, "delete">,
  retired: Pick<typeof orderMail.$inferSelect, "id"> & { key: string },
) {
  const [pending] = await getDb(db)
    .select({ key: orderMail.contentObjectKey })
    .from(orderMail)
    .where(
      and(
        eq(orderMail.id, retired.id),
        arrayContains(orderMail.pendingDeleteKeys, [retired.key]),
      ),
    )
    .limit(1);
  await deleteRetiredUpload(storage, retired.key, pending, () =>
    getDb(db)
      .update(orderMail)
      .set({
        pendingDeleteKeys: sql`array_remove(${orderMail.pendingDeleteKeys}, ${retired.key})`,
      })
      .where(eq(orderMail.id, retired.id)),
  );
}

/** Only the exact retired upload is disposable; its durable receipt survives errors/crashes. */
async function deleteRetiredAttachmentKey(
  db: Database,
  storage: OrderMailAttachmentStorage,
  retired: Pick<typeof orderMailAttachment.$inferSelect, "id"> & {
    key: string;
  },
) {
  const [pending] = await getDb(db)
    .select({ key: orderMailAttachment.pendingObjectKey })
    .from(orderMailAttachment)
    .where(
      and(
        eq(orderMailAttachment.id, retired.id),
        arrayContains(orderMailAttachment.pendingDeleteKeys, [retired.key]),
      ),
    )
    .limit(1);
  await deleteRetiredUpload(storage, retired.key, pending, () =>
    getDb(db)
      .update(orderMailAttachment)
      .set({
        pendingDeleteKeys: sql`array_remove(${orderMailAttachment.pendingDeleteKeys}, ${retired.key})`,
      })
      .where(eq(orderMailAttachment.id, retired.id)),
  );
}

const ORIGINAL_DISPOSAL_PAGE_SIZE = 50;

type RetiredAttachmentCursor = {
  createdAt: string;
  id: string;
};

type OriginalDisposalPageResult = {
  cleared: number;
  more: boolean;
  nextAfterId: string | null;
  failures?: unknown[];
  nextRetiredAfter?: RetiredAttachmentCursor | null;
};

function disposalPageFailures(failures: unknown[], continueOnError: boolean) {
  if (!failures.length) return {};
  if (continueOnError && !failures.some(isHouseholdGateRefusal))
    return { failures };
  throw new AggregateError(
    failures,
    failures
      .flatMap((error) =>
        describeErrorCauses(error).causes.map((cause) => cause.message),
      )
      .join("\n"),
  );
}

/** A correction can restore readable bytes while retired uploads still need disposal. */
async function retryRetiredOriginalKeys(
  db: Database,
  storage: OrderMailAttachmentStorage,
  limit: number,
  after: RetiredAttachmentCursor | null,
) {
  const { rows } = await getDb(db).execute<{
    id: string;
    keys: string[];
    createdAt: string;
    attachment: boolean;
  }>(sql`
    SELECT id, keys, "createdAt"::text, attachment
    FROM (
      SELECT id, "createdAt", "pendingDeleteKeys" AS keys, true AS attachment
      FROM ${orderMailAttachment}
      WHERE cardinality("pendingDeleteKeys") > 0
      UNION ALL
      SELECT id, "createdAt", "pendingDeleteKeys" AS keys, false AS attachment
      FROM ${orderMail}
      WHERE cardinality("pendingDeleteKeys") > 0
    ) retired
    ${after ? sql`WHERE ("createdAt", id) > (${after.createdAt}::timestamp, ${after.id}::uuid)` : sql``}
    ORDER BY retired."createdAt", id
    LIMIT ${limit + 1}
  `);
  // Equal cursor tuples from different tables must be retried on the same page.
  const boundary = rows[limit - 1];
  const next = rows[limit];
  const includeNext =
    boundary &&
    next &&
    boundary.id === next.id &&
    boundary.createdAt === next.createdAt;
  const pending = rows.slice(0, includeNext ? limit + 1 : limit);
  const failures: unknown[] = [];
  for (const { id, keys, attachment } of pending)
    for (const key of keys) {
      try {
        if (!attachment)
          await deleteRetiredContentKey(db, productionOrderMailContentStorage, {
            id,
            key,
          });
        else await deleteRetiredAttachmentKey(db, storage, { id, key });
      } catch (error) {
        failures.push(error);
      }
    }
  const last = pending.at(-1);
  return {
    failures,
    more: rows.length > limit,
    nextRetiredAfter:
      rows.length > limit && last
        ? { createdAt: last.createdAt, id: last.id }
        : null,
  };
}

/**
 * Durable paged retry for disposal: clears up to `limit` unrelated Emails whose
 * original survived (disposal failed after its disposition committed); a
 * protected original is kept, as at resolve time.
 */
export async function disposeUnrelatedOriginalsPage(
  db: Database,
  storage: OrderMailAttachmentStorage,
  {
    limit = ORIGINAL_DISPOSAL_PAGE_SIZE,
    afterId = null,
    retiredAfter = null,
    continueOnError = false,
  }: {
    continueOnError?: boolean;
    limit?: number;
    afterId?: string | null;
    retiredAfter?: RetiredAttachmentCursor | null;
  } = {},
): Promise<OriginalDisposalPageResult> {
  const failures: unknown[] = [];
  let moreRetiredKeys = false;
  let nextRetiredAfter: RetiredAttachmentCursor | null = null;
  if (!afterId || retiredAfter !== null) {
    const retried = await retryRetiredOriginalKeys(
      db,
      storage,
      limit,
      retiredAfter,
    );
    failures.push(...retried.failures);
    moreRetiredKeys = retried.more;
    nextRetiredAfter = retried.nextRetiredAfter;
    if (!afterId && !retiredAfter) {
      try {
        await cleanupAbandonedMailAttachmentUploads(db, storage);
      } catch (error) {
        failures.push(error);
      }
      try {
        await cleanupAbandonedMailContentUploads(
          db,
          productionOrderMailContentStorage,
        );
      } catch (error) {
        failures.push(error);
      }
    }
  }
  let cleared = 0;
  let moreEmails = false;
  let nextAfterId: string | null = null;
  if (!retiredAfter || afterId !== null) {
    const retainedRows = await getDb(db)
      .select({
        id: emailTable.id,
        orderMailId: emailTable.orderMailId,
        ledgerPartyId: emailTable.ledgerPartyId,
        mailboxId: emailTable.mailboxId,
        messageId: emailTable.messageId,
      })
      .from(emailTable)
      .where(
        and(
          eq(emailTable.provider, "gmail"),
          notDeleted(emailTable),
          eq(emailTable.classification, "unrelated"),
          isNotNull(emailTable.orderMailId),
          isNull(emailTable.contentClearedAt),
          afterId
            ? gt(emailTable.id, parseEntityId("email", afterId))
            : undefined,
        ),
      )
      .orderBy(asc(emailTable.id))
      .limit(limit + 1);
    moreEmails = retainedRows.length > limit;
    const retained = moreEmails ? retainedRows.slice(0, limit) : retainedRows;
    for (const message of retained) {
      try {
        if (
          !message.orderMailId ||
          (await isUnrelatedOriginalProtected(db, message))
        )
          continue;
        const result = await disposeOriginal(
          db,
          message,
          storage,
          productionOrderMailContentStorage,
          { id: message.id, orderMailId: message.orderMailId },
        );
        if (result === "cleared") cleared += 1;
      } catch (error) {
        failures.push(error);
      }
    }
    nextAfterId = moreEmails ? (retained.at(-1)?.id ?? null) : null;
  }
  return {
    ...disposalPageFailures(failures, continueOnError),
    cleared,
    more: moreEmails || moreRetiredKeys,
    nextAfterId,
    nextRetiredAfter,
  };
}

/** Paged expiry disposal for abandoned member-search caches; assigned import evidence stays frozen. */
export async function disposeExpiredSearchOriginalsPage(
  db: Database,
  storage: OrderMailAttachmentStorage,
  now = new Date(),
  {
    limit = ORIGINAL_DISPOSAL_PAGE_SIZE,
    afterId = null,
    continueOnError = false,
  }: {
    limit?: number;
    afterId?: string | null;
    continueOnError?: boolean;
  } = {},
): Promise<OriginalDisposalPageResult> {
  const expired = await getDb(db)
    .select()
    .from(emailTable)
    .where(
      and(
        notDeleted(emailTable),
        eq(emailTable.searchOrigin, "member_search"),
        lte(emailTable.searchExpiresAt, now),
        isNull(emailTable.contentClearedAt),
        afterId
          ? gt(emailTable.id, parseEntityId("email", afterId))
          : undefined,
      ),
    )
    .orderBy(asc(emailTable.id))
    .limit(limit);
  let cleared = 0;
  const failures: unknown[] = [];
  for (const candidate of expired) {
    try {
      if (
        (await deferClassificationRefresh(
          db,
          "classification_only",
          candidate,
        )) ||
        (await isUnrelatedOriginalProtected(db, candidate))
      )
        continue;
      const disposed = await withTransactionDatabase(db, async (tx) => {
        // Mail reads and controls lock Run before Email. A changed assignment is
        // preserved for the next pass instead of acquiring another Run out of order.
        if (candidate.runId)
          await getDb(tx)
            .select({ id: run.id })
            .from(run)
            .where(eq(run.id, candidate.runId))
            .for("share");
        const [email] = await getDb(tx)
          .select()
          .from(emailTable)
          .where(
            and(
              eq(emailTable.id, candidate.id),
              notDeleted(emailTable),
              eq(emailTable.searchOrigin, "member_search"),
              lte(emailTable.searchExpiresAt, now),
              isNull(emailTable.contentClearedAt),
            ),
          )
          .for("update")
          .limit(1);
        if (
          !email ||
          email.runId !== candidate.runId ||
          (await deferClassificationRefresh(
            tx,
            "classification_only",
            email,
          )) ||
          (await hasAcceptedEmailAssociation(tx, email))
        )
          return false;
        const result = await disposeOriginal(
          tx,
          email,
          storage,
          productionOrderMailContentStorage,
          undefined,
          now,
        );
        return result === "cleared";
      });
      if (disposed) cleared += 1;
    } catch (error) {
      failures.push(error);
    }
  }
  const more = expired.length >= limit;
  return {
    ...disposalPageFailures(failures, continueOnError),
    cleared,
    more,
    nextAfterId: more ? (expired.at(-1)?.id ?? null) : null,
  };
}

class GmailPersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GmailPersistenceError";
  }
}

export const dateFromInternalDate = (value: string | null): Date | null => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new GmailPersistenceError(
      "Gmail message has an invalid internal date",
    );
  }
  return date;
};

export type PreparedOrderMailContent =
  | { kind: "retained"; orderMailId: string }
  | {
      kind: "uploaded";
      orderMailId: string;
      key: string;
      rawChecksum: string;
      hasRetainedText: boolean;
      hasRetainedBody: boolean;
      headers: Record<string, string> | null;
    };

/** Stage `OrderMail` content bytes in R2 before source publication; reservation fences cleaner during PUT. */
async function discardOwnedMailContentUpload(
  db: Database,
  key: string,
  storage: OrderMailContentStorage,
) {
  try {
    await discardMailContentUpload(db, key, storage);
  } catch (error) {
    log.warn("Gmail content upload cleanup will retry during maintenance", {
      error: describeErrorCauses(error),
    });
  }
}

export type StagedOrderMailContentUpload = {
  key: string;
  hasRetainedText: boolean;
  hasRetainedBody: boolean;
  headers: Record<string, string> | null;
};

/** Reserve, upload under a locked transaction, and compute retention metadata for OrderMail content. */
export async function stageOrderMailContentUpload(
  db: Database,
  input: {
    orderMailId: string;
    content: Parameters<typeof putOrderMailContent>[2];
    storage: OrderMailContentStorage;
    existingHeaders?: Record<string, string> | null;
  },
): Promise<StagedOrderMailContentUpload> {
  const attemptId = crypto.randomUUID();
  const key = orderMailContentKey(input.orderMailId, attemptId);
  await reserveMailContentUpload(db, { key, attemptId });
  try {
    await withTransaction(db, async (tx) => {
      await lockMailContentUpload(tx, key);
      await putOrderMailContent(input.storage, key, input.content);
    });
    return {
      key,
      hasRetainedText: hasRetainedMailText(input.content),
      hasRetainedBody: hasRetainedMailBody(input.content),
      headers:
        input.existingHeaders ?? compactOrderMailHeaders(input.content.headers),
    };
  } catch (error) {
    await discardOwnedMailContentUpload(db, key, input.storage);
    throw error;
  }
}

export async function prepareOrderMailContent(
  db: Database,
  input: {
    ledgerPartyId: string;
    mail: GmailOrderMail;
    originalChecksum?: string;
    existingOrderMailId?: string | null;
    storage?: OrderMailContentStorage;
  },
): Promise<PreparedOrderMailContent> {
  if (isTransaction(getDb(db)))
    throw new GmailPersistenceError(
      "Content preparation requires a root database",
    );
  const storage = input.storage ?? productionOrderMailContentStorage;
  const rawChecksum =
    input.originalChecksum ?? (await sha256Hex(JSON.stringify(input.mail)));
  if (input.existingOrderMailId) {
    const ownerId = parseEntityId("ledgerParty", input.ledgerPartyId);
    const [existing] = await readRetainedMailIdentity(db, {
      ledgerPartyIds: [ownerId],
      mailboxId: input.mail.mailboxId,
      messageId: input.mail.messageId,
      orderMailIds: [input.existingOrderMailId],
    });
    if (
      existing?.rawChecksum === rawChecksum &&
      (existing.contentObjectKey !== null || existing.hasRetainedText)
    ) {
      return { kind: "retained", orderMailId: existing.id };
    }
  }
  const parsedContent = retainedMailContent.parse({
    snippet: input.mail.snippet,
    bodyText: input.mail.bodyText,
    bodyHtml: input.mail.bodyHtml,
    headers: input.mail.headers,
    labelIds: [...input.mail.labelIds],
  });
  const orderMailId = crypto.randomUUID();
  const staged = await stageOrderMailContentUpload(db, {
    orderMailId,
    content: parsedContent,
    storage,
  });
  return {
    kind: "uploaded",
    orderMailId,
    rawChecksum,
    ...staged,
  };
}

/** Email serializes shell acquisition; retries update its content pointer in place. */
export const upsertOrderMail = async (
  db: Database,
  ledgerPartyId: string,
  mail: GmailOrderMail,
  originalChecksum?: string,
  preparedContent?: PreparedOrderMailContent,
  contentStorage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<string> => {
  const ownerId = parseEntityId("ledgerParty", ledgerPartyId);
  const rawChecksum =
    originalChecksum ?? (await sha256Hex(JSON.stringify(mail)));
  let ownedUploadKey: string | null = null;
  let staged = preparedContent;
  if (!staged) {
    if (isTransaction(getDb(db))) {
      throw new GmailPersistenceError(
        "OrderMail content must be staged before entering a publication transaction",
      );
    }
    staged = await prepareOrderMailContent(db, {
      ledgerPartyId,
      mail,
      originalChecksum: rawChecksum,
      storage: contentStorage,
    });
    if (staged.kind === "uploaded") ownedUploadKey = staged.key;
  }
  try {
    return await joinGmailPublication(db, async (tx) => {
      const [email] = await tx
        .select({
          id: emailTable.id,
          orderMailId: emailTable.orderMailId,
        })
        .from(emailTable)
        .where(
          and(
            messageWhere({
              ledgerPartyId,
              mailboxId: mail.mailboxId,
              messageId: mail.messageId,
            }),
            notDeleted(emailTable),
          ),
        )
        .for("update")
        .limit(1);
      if (!email)
        throw new GmailPersistenceError(
          "Gmail original has no live Email owner",
        );
      const [existing] = email.orderMailId
        ? await readRetainedMailIdentity(
            tx,
            {
              ledgerPartyIds: [ownerId],
              mailboxId: mail.mailboxId,
              messageId: mail.messageId,
              orderMailIds: [email.orderMailId],
            },
            "update",
          )
        : [];
      if (email.orderMailId && !existing)
        throw new GmailPersistenceError(
          "Gmail Email original pointer is outside its owner",
        );
      if (existing) await assertMailSourceIdentityReady(tx, existing);
      const sameChecksum = existing?.rawChecksum === rawChecksum;
      const needsRestore =
        sameChecksum &&
        existing.contentObjectKey === null &&
        !existing.hasRetainedText;
      if (sameChecksum && !needsRestore) {
        await recordChange(tx, { kind: "source", categories: ["email"] });
        return existing.id;
      }
      if (!staged || staged.kind !== "uploaded") {
        throw new GmailPersistenceError(
          "Prepared retained content changed before publication",
        );
      }
      if (staged.rawChecksum !== rawChecksum) {
        throw new GmailPersistenceError(
          "Prepared OrderMail content checksum mismatch",
        );
      }
      await lockMailContentUpload(tx, staged.key);
      const contentFields = {
        contentObjectKey: staged.key,
        hasRetainedText: staged.hasRetainedText,
        hasRetainedBody: staged.hasRetainedBody,
        headers: staged.headers,
      };
      let id: string;
      if (needsRestore) {
        id = existing.id;
        await tx
          .update(orderMail)
          .set(contentFields)
          .where(eq(orderMail.id, existing.id));
        await finalizeMailContentUpload(tx, staged.key);
      } else {
        id = staged.orderMailId;
        const inserted = await tx
          .insert(orderMail)
          .values({
            id,
            ledgerPartyId: ownerId,
            rawChecksum,
            ...contentFields,
          })
          .returning({ id: orderMail.id });
        if (!inserted.some((fact) => fact.id === id))
          throw new GmailPersistenceError("Gmail mail upsert returned no id");
        await finalizeMailContentUpload(tx, staged.key);
        await assertMailSourceIdentityReady(tx, {
          id,
          ledgerPartyId: ownerId,
          mailboxId: mail.mailboxId,
          messageId: mail.messageId,
        });
      }
      await tx
        .update(emailTable)
        .set({ orderMailId: id })
        .where(eq(emailTable.id, email.id));
      await recordChange(tx, { kind: "source", categories: ["email"] });
      return id;
    });
  } finally {
    if (ownedUploadKey) {
      await discardOwnedMailContentUpload(db, ownedUploadKey, contentStorage);
    }
  }
};

/**
 * Rows saved before part identity are keyed by Gmail's attachment id, which
 * changes on every fetch. Re-key a matching legacy row to the part while
 * preserving its stored bytes and image link. Ambiguous labels need a
 * matching payload checksum.
 */
const adoptLegacyAttachment = async (
  database: ReturnType<typeof getDb>,
  input: {
    orderMailId: string;
    attachment: GmailOrderMailAttachment;
    checksum?: string;
  },
): Promise<boolean> => {
  const [adopted] = await database
    .update(orderMailAttachment)
    .set({
      providerAttachmentId: input.attachment.sourceKey,
      updatedAt: new Date(),
    })
    .where(
      eq(
        orderMailAttachment.id,
        sql`(SELECT candidate.id FROM (
          SELECT a.id, count(*) OVER () AS matches FROM "OrderMailAttachment" a
          WHERE a."orderMailId" = ${input.orderMailId}
            AND (a."providerAttachmentId" NOT LIKE 'gmail:%' OR a."providerAttachmentId" LIKE 'gmail:me:%')
            AND a.filename = ${input.attachment.filename}
            AND a."mimeType" = ${input.attachment.mimeType}
            ${input.checksum ? sql`AND a.checksum = ${input.checksum}` : sql``}
          ORDER BY a."createdAt", a.id LIMIT 1
        ) candidate WHERE ${input.checksum ? sql`true` : sql`candidate.matches = 1`})`,
      ),
    )
    .returning({
      pendingObjectKey: orderMailAttachment.pendingObjectKey,
      imageId: orderMailAttachment.imageId,
    });
  return Boolean(adopted?.pendingObjectKey || adopted?.imageId);
};

/** Exact part keys and unambiguous legacy labels can skip downloading bytes. */
export async function retainedAttachmentParts(
  db: Database,
  orderMailId: string | null,
  attachments: readonly GmailOrderMailAttachment[],
): Promise<ReadonlySet<string>> {
  if (!orderMailId || !attachments.length) return new Set();
  const rows = await getDb(db)
    .select({
      key: orderMailAttachment.providerAttachmentId,
      filename: orderMailAttachment.filename,
      mimeType: orderMailAttachment.mimeType,
      retained: sql<boolean>`(coalesce(${orderMailAttachment.pendingObjectKey} <> '', false) or ${orderMailAttachment.imageId} is not null)`,
    })
    .from(orderMailAttachment)
    .where(eq(orderMailAttachment.orderMailId, orderMailId))
    .orderBy(asc(orderMailAttachment.createdAt), asc(orderMailAttachment.id));
  const exact = new Map(rows.map((row) => [row.key, row]));
  const legacy = rows.filter(
    ({ key }) => !key.startsWith("gmail:") || key.startsWith("gmail:me:"),
  );
  const retained = new Set<string>();
  const label = (part: GmailOrderMailAttachment) =>
    JSON.stringify([part.filename, part.mimeType]);
  const labelCounts = new Map<string, number>();
  for (const part of attachments) {
    const key = label(part);
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  for (const attachment of attachments) {
    let matched = exact.get(attachment.sourceKey);
    if (!matched && labelCounts.get(label(attachment)) === 1) {
      const candidates = legacy.filter(
        (row) =>
          row.filename === attachment.filename &&
          row.mimeType === attachment.mimeType,
      );
      if (candidates.length === 1) [matched] = candidates;
    }
    if (matched?.retained) retained.add(attachment.sourceKey);
  }
  return retained;
}

/** Register only missing staged payloads before publication can PUT any bytes.
 * Reservations outlive enclosing rollbacks; unused attempts are reaped daily. */
export async function reserveGmailAttachmentUploads(
  db: Database,
  input: {
    orderMailId: string | null;
    attachments: readonly GmailOrderMailAttachment[];
    payloads: ReadonlyMap<string, string>;
    retainedParts?: ReadonlySet<string>;
  },
): Promise<ReadonlyMap<string, string>> {
  const keys = new Map<string, string>();
  const retained =
    input.retainedParts ??
    (await retainedAttachmentParts(db, input.orderMailId, input.attachments));
  for (const attachment of input.attachments) {
    if (!(attachment.dataBase64Url ?? input.payloads.get(attachment.sourceKey)))
      continue;
    if (retained.has(attachment.sourceKey)) continue;
    const attemptId = crypto.randomUUID();
    const key = `${orderMailAttachmentKey(crypto.randomUUID())}/${attemptId}`;
    await reserveMailAttachmentUpload(db, { key, attemptId });
    keys.set(attachment.sourceKey, key);
  }
  return keys;
}

async function preserveExistingAttachment(
  db: Database,
  input: {
    orderMailId: string;
    attachment: GmailOrderMailAttachment;
    checksum?: string;
    prepared?: PreparedOrderMailAttachment;
  },
): Promise<boolean> {
  const database = getDb(db);
  const { orderMailId } = input;
  const providerAttachmentId = input.attachment.sourceKey;
  const [existing] = await database
    .select({
      pendingObjectKey: orderMailAttachment.pendingObjectKey,
      imageId: orderMailAttachment.imageId,
    })
    .from(orderMailAttachment)
    .where(
      and(
        eq(orderMailAttachment.orderMailId, orderMailId),
        eq(orderMailAttachment.providerAttachmentId, providerAttachmentId),
      ),
    )
    .limit(1);
  if (existing?.pendingObjectKey || existing?.imageId) return true;
  if (
    !existing &&
    input.prepared?.kind !== "missing" &&
    (await joinGmailPublication(db, async (tx) => {
      const adopted = await adoptLegacyAttachment(tx, {
        ...input,
        checksum:
          input.prepared?.kind === "uploaded"
            ? input.prepared.checksum
            : undefined,
      });
      if (adopted)
        await recordChange(tx, { kind: "source", categories: ["email"] });
      return adopted;
    }))
  )
    return true;
  return false;
}

async function writeAttachmentMetadata(
  db: Database,
  input: { orderMailId: string; attachment: GmailOrderMailAttachment },
  checksum: string,
  stagedKey: string | null,
) {
  const fields = {
    filename: input.attachment.filename,
    mimeType: input.attachment.mimeType,
    checksum,
    ...(stagedKey === null ? {} : { pendingObjectKey: stagedKey }),
  };
  return joinGmailPublication(db, async (tx) => {
    const [row] = await tx
      .insert(orderMailAttachment)
      .values({
        orderMailId: input.orderMailId,
        providerAttachmentId: input.attachment.sourceKey,
        ...fields,
      })
      .onConflictDoUpdate({
        target: [
          orderMailAttachment.orderMailId,
          orderMailAttachment.providerAttachmentId,
        ],
        set: { ...fields, updatedAt: new Date() },
      })
      .returning({ id: orderMailAttachment.id });
    if (!row) throw new GmailPersistenceError("Attachment upsert had no id");
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return row;
  });
}

export type PreparedOrderMailAttachment =
  | { kind: "retained" }
  | { kind: "missing"; checksum: string }
  | { kind: "uploaded"; key: string; checksum: string };

/** Acquire bytes before source publication; the reservation fences the cleaner during PUT. */
export async function prepareOrderMailAttachment(
  db: Database,
  input: {
    attachment: GmailOrderMailAttachment;
    payload: string | undefined;
    uploadKey: string | undefined;
    storage: OrderMailAttachmentStorage;
  },
): Promise<PreparedOrderMailAttachment> {
  if (isTransaction(getDb(db)))
    throw new GmailPersistenceError(
      "Attachment preparation requires a root database",
    );
  const bytes = input.payload ? Buffer.from(input.payload, "base64url") : null;
  if (!bytes)
    return {
      kind: "missing",
      checksum: await sha256Hex(
        JSON.stringify({ sourceKey: input.attachment.sourceKey, data: null }),
      ),
    };
  if (!input.uploadKey) return { kind: "retained" };
  const key = input.uploadKey;
  await withTransaction(db, async (tx) => {
    await lockMailAttachmentUpload(tx, key);
    await input.storage.put(key, bytes, input.attachment.mimeType);
  });
  return { kind: "uploaded", key, checksum: await sha256Hex(bytes) };
}

/** DB-only adoption; current/promoted bytes always outrank prepared metadata. */
export async function publishStagedOrderMailAttachment(
  db: Database,
  input: {
    orderMailId: string;
    attachment: GmailOrderMailAttachment;
    prepared: PreparedOrderMailAttachment;
  },
): Promise<void> {
  if (!isTransaction(getDb(db)))
    throw new GmailPersistenceError(
      "Staged attachment publication requires a transaction",
    );
  if (await preserveExistingAttachment(db, input)) return;
  if (input.prepared.kind === "retained")
    throw new GmailPersistenceError(
      "Prepared retained attachment changed before publication",
    );
  if (input.prepared.kind === "missing") {
    await writeAttachmentMetadata(db, input, input.prepared.checksum, null);
    return;
  }
  await lockMailAttachmentUpload(db, input.prepared.key);
  await writeAttachmentMetadata(
    db,
    input,
    input.prepared.checksum,
    input.prepared.key,
  );
  await finalizeMailAttachmentUpload(db, input.prepared.key);
}

const EVENT_INSERT_CHUNK = 1_000;

/**
 * Record history changes for messages Cubby saved. An event for a message it
 * never saved (deleted before it was fetched, or never listed) is dropped and
 * counted: rejecting it would hold the mailbox cursor back forever.
 */
export const persistGmailEvents = async (
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    events: readonly GmailOrderMailEvent[];
  },
): Promise<{ saved: number; dropped: number }> => {
  if (input.events.length === 0) return { saved: 0, dropped: 0 };
  const ledgerPartyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  return withTransaction(db, async (tx) => {
    const known = new Map(
      (
        await tx
          .select({ messageId: emailTable.messageId, id: orderMail.id })
          .from(orderMail)
          .innerJoin(emailTable, retainedMailJoin)
          .where(
            and(
              eq(orderMail.ledgerPartyId, ledgerPartyId),
              eq(emailTable.provider, "gmail"),
              notDeleted(emailTable),
              eq(emailTable.mailboxId, input.mailboxId),
              inArray(emailTable.messageId, [
                ...new Set(input.events.map((event) => event.messageId)),
              ]),
            ),
          )
      ).map((row) => [row.messageId, row.id]),
    );
    const rows = input.events.flatMap((event) => {
      const orderMailId = known.get(event.messageId);
      return orderMailId
        ? [
            {
              orderMailId,
              event: event.kind,
              occurredAt: null,
              sourceKey: event.sourceKey,
              payload: {
                mailboxId: event.mailboxId,
                historyId: event.historyId,
                messageId: event.messageId,
                threadId: event.threadId,
                labelIds: event.labelIds,
              },
            },
          ]
        : [];
    });
    // An already recorded event, including a repeat within this page, counts
    // as saved. Chunks keep a large history page under the bind-parameter limit.
    for (let offset = 0; offset < rows.length; offset += EVENT_INSERT_CHUNK)
      await tx
        .insert(orderMailEvent)
        .values(rows.slice(offset, offset + EVENT_INSERT_CHUNK))
        .onConflictDoNothing();
    const saved = rows.length;
    if (saved)
      await recordChange(tx, { kind: "source", categories: ["email"] });
    return { saved, dropped: input.events.length - saved };
  });
};

/** Better Auth account-table adapter; token refresh itself remains injectable. */
export const createBetterAuthGmailAccountStore = (
  db: Database,
  mailboxId?: string,
): GmailAccountTokenStore => ({
  async findGoogleAccount(userId): Promise<GmailAccountTokenRecord | null> {
    const row = await getDb(db)
      .select({
        id: account.id,
        userId: account.userId,
        providerId: account.providerId,
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        accessTokenExpiresAt: account.accessTokenExpiresAt,
      })
      .from(account)
      .where(
        and(
          eq(account.userId, userId),
          eq(account.providerId, "google"),
          mailboxId ? eq(account.accountId, mailboxId) : undefined,
        ),
      )
      .orderBy(account.id)
      .limit(1);
    return row[0] ?? null;
  },
  // The exact `account.id` the token was read from, fenced on the refresh
  // token used and on expiry; an omitted refresh token is kept.
  updateGoogleAccount: (accountId, patch, usedRefreshToken) =>
    writeGoogleOAuthTokens(db, accountId, patch, usedRefreshToken),
});
