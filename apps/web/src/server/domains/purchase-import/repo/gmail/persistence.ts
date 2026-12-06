import type { EmailExecutionPolicy } from "@cubby/schemas/email-fields";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  mailboxCoverage,
  retainedMailContent,
  MAILBOX_RESEARCH_VERSION,
  type MailboxCoverage,
  type MailboxClassification,
  type MailboxClassificationStage,
  type EmailStatus,
} from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/shared/sha256";
import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  notLike,
  lte,
  or,
  ne,
  sql,
} from "drizzle-orm";

import { describeErrorCauses } from "~/lib/error-diagnostics";
import type { Database, DrizzleTransaction } from "~/server/db";
import { account } from "~/server/db/auth.schema";
import {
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
  email as emailTable,
  orderMail,
  orderMailAttachment,
  orderMailEvent,
  run,
} from "~/server/db/schema";
import { hasAcceptedEmailAssociation } from "~/server/domains/email/repo/email";
import { writeEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { clearMissingOriginalResearchForEmail } from "~/server/domains/email/repo/missing-original-disposition";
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
} from "~/server/domains/mail/repo/mail-attachment-uploads";
import {
  compactOrderMailHeaders,
  hasRetainedMailBody,
  hasRetainedMailText,
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
  type OrderMailContentStorage,
} from "~/server/domains/mail/repo/order-mail-content-storage";
import {
  readRetainedMailIdentity,
  retainedMailJoin,
} from "~/server/domains/mail/repo/retained-mail";
import type {
  GmailOrderMail,
  GmailOrderMailAttachment,
  GmailOrderMailEvent,
} from "~/server/domains/purchase-import/repo/gmail/types";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import {
  assertMailSourceIdentityReady,
  HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
  mailSourceIdentityBlocked,
} from "~/server/domains/purchase-import/repo/mail-source-identity";
import { recordChange } from "~/server/generic/changes/repo/change";
import { append, evidenceRow } from "~/server/kernel/api";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  deferClassificationRefresh,
  joinGmailPublication,
} from "./admitted-source";
import {
  orderMailAttachmentKey,
  type OrderMailAttachmentStorage,
} from "./attachment-storage";
import { wakeRetainedMailClassification } from "./execution-policy";
import { GmailAuthorizationError } from "./tokens";
import type {
  GmailAccountTokenPatch,
  GmailAccountTokenRecord,
  GmailAccountTokenStore,
} from "./tokens";

/** {@link withTransaction}, joining an enclosing Gmail publication instead. */
const publicationTransaction = <T>(
  db: Database,
  work: (tx: DrizzleTransaction) => Promise<T>,
) => joinGmailPublication(db, work, withTransaction);

export const loadGmailCursor = async (
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    provider?: string;
    /** Hold through the caller's checkpoint transaction before merging coverage. */
    lock?: true;
  },
): Promise<{ historyId: string | null; coverage: MailboxCoverage | null }> => {
  const query = getDb(db)
    .select({
      historyId: mailboxCursor.historyId,
      coverage: mailboxCursor.coverage,
    })
    .from(mailboxCursor)
    .where(mailboxWhere(input))
    .limit(1);
  const [row] = await (input.lock ? query.for("update") : query);
  return {
    historyId: row?.historyId ?? null,
    coverage: row?.coverage ? mailboxCoverage.parse(row.coverage) : null,
  };
};

const mailboxWhere = (input: {
  ledgerPartyId: string;
  mailboxId: string;
  provider?: string;
}) =>
  and(
    eq(
      mailboxCursor.ledgerPartyId,
      parseEntityId("ledgerParty", input.ledgerPartyId),
    ),
    eq(mailboxCursor.provider, input.provider ?? "gmail"),
    eq(mailboxCursor.mailboxId, input.mailboxId),
  );

/** Compare-and-swap the complete coverage, including page tokens, under its row lock. */
export async function checkpointMailboxCoverage(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    from: MailboxCoverage | null;
    to: MailboxCoverage;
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
    await tx
      .update(mailboxCursor)
      .set({
        coverage: input.to,
        historyId: input.to.history.historyId,
        lastPolledAt: new Date(),
        updatedAt: new Date(),
      })
      .where(mailboxWhere(input));
    return true;
  });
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
/** Migrated rows carry `legacy:<ledgerPartyId>` because their mailbox was unknown. */
const LEGACY_MAILBOX_PREFIX = "legacy:";

/**
 * A current mailbox's copy supersedes the migrated legacy row of the same
 * message, which no sync writes again: a pending one is excluded. Rows held
 * for historical ownership review stay as they are.
 */
async function supersedeLegacyEmail(
  tx: DrizzleTransaction,
  input: { ledgerPartyId: string; mailboxId: string; messageId: string },
) {
  return supersedeLegacyEmails(tx, {
    ledgerPartyId: input.ledgerPartyId,
    mailboxId: input.mailboxId,
    messageIds: [input.messageId],
  });
}

/** Set-based legacy supersession for a batch of newly observed mailbox messages. */
export async function supersedeLegacyEmails(
  tx: DrizzleTransaction,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageIds: readonly string[];
  },
) {
  if (
    !input.messageIds.length ||
    input.mailboxId.startsWith(LEGACY_MAILBOX_PREFIX)
  )
    return false;
  const superseded = await tx
    .update(emailTable)
    .set({ status: "excluded", updatedAt: new Date() })
    .where(
      and(
        eq(
          emailTable.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(emailTable.provider, "gmail"),
        // Migration 0025 wrote exactly `legacy:<ledgerPartyId>`; an exact key
        // uses the mailbox/message index instead of scanning the party.
        eq(
          emailTable.mailboxId,
          `${LEGACY_MAILBOX_PREFIX}${input.ledgerPartyId}`,
        ),
        inArray(emailTable.messageId, [...input.messageIds]),
        eq(emailTable.status, "pending"),
        isNull(emailTable.deletedAt),
        or(
          isNull(emailTable.classificationVersion),
          ne(
            emailTable.classificationVersion,
            HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
          ),
        ),
      ),
    )
    .returning({ id: emailTable.id });
  await emitEmailRunAssignment(
    tx,
    superseded.map(({ id }) => id),
  );
  return superseded.length > 0;
}

export async function readExistingGmailMessageIds(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageIds: readonly string[];
  },
): Promise<Set<string>> {
  if (!input.messageIds.length) return new Set();
  const rows = await getDb(db)
    .select({ messageId: emailTable.messageId })
    .from(emailTable)
    .where(
      and(
        eq(
          emailTable.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(emailTable.provider, "gmail"),
        eq(emailTable.mailboxId, input.mailboxId),
        inArray(emailTable.messageId, [...input.messageIds]),
      ),
    );
  return new Set(rows.map((row) => row.messageId));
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
/** The Email a Run's coordinator worked on, for attributing its usage. */
export async function readRunEmailId(
  db: Database,
  input: { runId: string; mailboxId: string; messageId: string },
) {
  const [row] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .innerJoin(run, eq(run.ledgerPartyId, emailTable.ledgerPartyId))
    .where(
      and(
        eq(run.id, parseEntityId("run", input.runId)),
        eq(emailTable.provider, "gmail"),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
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
  return publicationTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "mail", mode: "member" });
    const { row, created } = await (
      await import("~/server/domains/purchase-import/repo/order-evidence")
    ).appendEmailIdentity(databaseForTransaction(tx), {
      where: messageWhere(input),
      values: () => ({
        ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
        mailboxId: input.mailboxId,
        provider: "gmail",
        messageId: input.messageId,
        checksum: input.checksum,
        ...fields,
      }),
    });
    await supersedeLegacyEmail(tx, input);
    await recordChange(tx, { kind: "source", categories: ["email"] });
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
    const nextUpdatedAt =
      unchanged && status === row.status ? row.updatedAt : new Date();
    await writeEmailStateWhere(
      tx,
      {
        ...fields,
        status,
        ...(unchanged && status === row.status
          ? {}
          : { updatedAt: nextUpdatedAt }),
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
          updatedAt: nextUpdatedAt,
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
  await publicationTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "mail", mode: "member" });
    const { row } = await (
      await import("~/server/domains/purchase-import/repo/order-evidence")
    ).appendEmailIdentity(databaseForTransaction(tx), {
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
    if (
      row.classificationVersion === HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION ||
      row.status === input.status
    )
      return;
    await tx
      .update(emailTable)
      .set({ status: input.status })
      .where(eq(emailTable.id, row.id));
    await emitEmailRunAssignment(tx, [row.id]);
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
  return publicationTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "mail", mode: "member" });
    const { row, created } = await (
      await import("~/server/domains/purchase-import/repo/order-evidence")
    ).appendEmailIdentity(databaseForTransaction(tx), {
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
          status: "pending",
        }) satisfies Omit<typeof emailTable.$inferInsert, "shortcode">,
    });
    const superseded = await supersedeLegacyEmail(tx, identity);
    // Keep the first observed headers, including absent headers, on re-fetch.
    const fields = mailboxMetadataFields(input, row);
    const changed =
      (
        ["orderMailId", "historyId", "executionPolicy", "searchOrigin"] as const
      ).some((key) => fields[key] !== row[key]) ||
      fields.searchExpiresAt?.getTime() !== row.searchExpiresAt?.getTime();
    const nextUpdatedAt = changed ? new Date() : row.updatedAt;
    if (changed)
      await writeEmailStateWhere(
        tx,
        { ...fields, updatedAt: nextUpdatedAt },
        eq(emailTable.id, row.id),
      );
    // A metadata replay saves no source. Legacy supersession still changes a
    // source row even when this mailbox's metadata is already current.
    if (created || changed || superseded)
      await recordChange(tx, { kind: "source", categories: ["email"] });
    return changed ? { ...row, ...fields, updatedAt: nextUpdatedAt } : row;
  });
}

function mailboxMetadataFields(
  input: Parameters<typeof saveMailboxMetadata>[1],
  row: typeof emailTable.$inferSelect,
) {
  return {
    orderMailId: row.orderMailId,
    historyId: input.mail.historyId ?? row.historyId,
    executionPolicy: input.executionPolicy,
    searchOrigin: input.memberSearch
      ? ("member_search" as const)
      : (row.searchOrigin ?? ("discovery" as const)),
    searchExpiresAt: input.memberSearch
      ? new Date(Date.now() + 7 * 86_400_000)
      : row.searchExpiresAt,
  };
}

/** Content disposal keeps identity, checksums and history; accepted evidence remains protected. */
export async function clearUnrelatedOriginal(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; messageId: string },
  storage: OrderMailAttachmentStorage,
  contentStorage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<{ orderMailId: string; checksum: string } | null> {
  return publicationTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "mail", mode: "member" });
    const [original] = await readRetainedMailIdentity(
      tx,
      {
        ledgerPartyIds: [parseEntityId("ledgerParty", input.ledgerPartyId)],
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      },
      "update",
    );
    if (!original) return null;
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
    const [currentMail] = await tx
      .select({
        contentObjectKey: orderMail.contentObjectKey,
        content: orderMail.content,
        headers: orderMail.headers,
      })
      .from(orderMail)
      .where(eq(orderMail.id, original.id))
      .limit(1);
    const retiredContentKey = currentMail?.contentObjectKey ?? null;
    const preservedHeaders =
      currentMail?.headers ??
      compactOrderMailHeaders(currentMail?.content?.headers);
    await tx
      .update(orderMail)
      .set({
        content: null,
        contentObjectKey: null,
        hasRetainedText: false,
        hasRetainedBody: false,
        headers: preservedHeaders,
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
    await (
      await import("~/server/kernel/api")
    ).emitWrites(databaseForTransaction(tx), {
      table: orderMail,
      ids: [original.id],
      columns: ["contentObjectKey", "hasRetainedText", "hasRetainedBody"],
    });
    await tx
      .update(emailTable)
      .set({ contentClearedAt: new Date() })
      .where(messageWhere(input));
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return null;
  });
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
  if (!pending || pending.key === retired.key) return;
  await storage.delete(retired.key);
  await getDb(db)
    .update(orderMail)
    .set({
      pendingDeleteKeys: sql`array_remove(${orderMail.pendingDeleteKeys}, ${retired.key})`,
    })
    .where(eq(orderMail.id, retired.id));
}

async function retryRetiredContentKeys(
  db: Database,
  storage: Pick<OrderMailContentStorage, "delete">,
  limit = ORIGINAL_DISPOSAL_PAGE_SIZE,
) {
  const rows = await getDb(db)
    .select({
      id: orderMail.id,
      keys: orderMail.pendingDeleteKeys,
    })
    .from(orderMail)
    .where(sql`cardinality(${orderMail.pendingDeleteKeys}) > 0`)
    .orderBy(asc(orderMail.createdAt), asc(orderMail.id))
    .limit(limit);
  const failures: unknown[] = [];
  for (const row of rows) {
    for (const key of row.keys) {
      try {
        await deleteRetiredContentKey(db, storage, { id: row.id, key });
      } catch (error) {
        failures.push(error);
      }
    }
  }
  return failures;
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
  if (!pending || pending.key === retired.key) return;
  await storage.delete(retired.key);
  await getDb(db)
    .update(orderMailAttachment)
    .set({
      pendingDeleteKeys: sql`array_remove(${orderMailAttachment.pendingDeleteKeys}, ${retired.key})`,
    })
    .where(eq(orderMailAttachment.id, retired.id));
}

const ORIGINAL_DISPOSAL_PAGE_SIZE = 50;

export type RetiredAttachmentCursor = {
  createdAt: string;
  id: string;
};

export type OriginalDisposalPageResult = {
  cleared: number;
  more: boolean;
  nextAfterId: string | null;
  nextRetiredAfter?: RetiredAttachmentCursor | null;
  gateBusy?: boolean;
};

/** A correction can restore readable bytes while unrelated retired uploads still need disposal. */
async function retryRetiredAttachmentKeys(
  db: Database,
  storage: OrderMailAttachmentStorage,
  limit = ORIGINAL_DISPOSAL_PAGE_SIZE,
  after: RetiredAttachmentCursor | null = null,
) {
  const rows = await getDb(db)
    .select({
      id: orderMailAttachment.id,
      keys: orderMailAttachment.pendingDeleteKeys,
      createdAt: sql<string>`${orderMailAttachment.createdAt}::text`,
    })
    .from(orderMailAttachment)
    .where(
      and(
        sql`cardinality(${orderMailAttachment.pendingDeleteKeys}) > 0`,
        after
          ? sql`(${orderMailAttachment.createdAt}, ${orderMailAttachment.id}) > (${after.createdAt}::timestamp, ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(orderMailAttachment.createdAt), asc(orderMailAttachment.id))
    .limit(limit + 1);
  const more = rows.length > limit;
  const pending = more ? rows.slice(0, limit) : rows;
  const failures: unknown[] = [];
  for (const row of pending)
    for (const key of row.keys) {
      try {
        await deleteRetiredAttachmentKey(db, storage, { id: row.id, key });
      } catch (error) {
        failures.push(error);
      }
    }
  const last = pending.at(-1);
  return {
    failures,
    more,
    nextRetiredAfter:
      more && last ? { createdAt: last.createdAt, id: last.id } : null,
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
  }: {
    limit?: number;
    afterId?: string | null;
    retiredAfter?: RetiredAttachmentCursor | null;
  } = {},
): Promise<OriginalDisposalPageResult> {
  const failures: unknown[] = [];
  let moreRetiredKeys = false;
  let nextRetiredAfter: RetiredAttachmentCursor | null = null;
  if (!afterId || retiredAfter !== null) {
    const retried = await retryRetiredAttachmentKeys(
      db,
      storage,
      limit,
      retiredAfter,
    );
    failures.push(...retried.failures);
    moreRetiredKeys = retried.more && retried.failures.length === 0;
    nextRetiredAfter = moreRetiredKeys ? retried.nextRetiredAfter : null;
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
      failures.push(
        ...(await retryRetiredContentKeys(
          db,
          productionOrderMailContentStorage,
          limit,
        )),
      );
    }
  }
  let cleared = 0;
  let moreEmails = false;
  let gateBusy = false;
  let nextAfterId: string | null = null;
  if (!retiredAfter || afterId !== null) {
    const retainedRows = await getDb(db)
      .select({
        id: emailTable.id,
        ledgerPartyId: emailTable.ledgerPartyId,
        mailboxId: emailTable.mailboxId,
        messageId: emailTable.messageId,
      })
      .from(emailTable)
      .where(
        and(
          eq(emailTable.provider, "gmail"),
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
    const { isHouseholdWriteBusy } = await import("~/server/kernel/gate");
    let lastCompletedId: string | null = afterId;
    for (const message of retained) {
      try {
        const protectedOriginal = await clearUnrelatedOriginal(
          db,
          message,
          storage,
        );
        if (!protectedOriginal) cleared += 1;
        lastCompletedId = message.id;
      } catch (error) {
        if (isHouseholdWriteBusy(error)) {
          gateBusy = true;
          moreEmails = true;
          break;
        }
        failures.push(error);
        lastCompletedId = message.id;
      }
    }
    nextAfterId = gateBusy
      ? lastCompletedId
      : moreEmails
        ? (retained.at(-1)?.id ?? null)
        : null;
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      failures
        .flatMap((error) =>
          describeErrorCauses(error).causes.map((cause) => cause.message),
        )
        .join("\n"),
    );
  return {
    cleared,
    more: moreEmails || moreRetiredKeys,
    nextAfterId,
    nextRetiredAfter,
    gateBusy,
  };
}

/**
 * Durable retry for disposal: an unrelated Email whose original
 * survived (disposal failed after its disposition committed) is disposed of
 * again; a protected original is kept, as at resolve time.
 */
export async function disposeUnrelatedOriginals(
  db: Database,
  storage: OrderMailAttachmentStorage,
  limit = ORIGINAL_DISPOSAL_PAGE_SIZE,
) {
  return (await disposeUnrelatedOriginalsPage(db, storage, { limit })).cleared;
}

/** Paged expiry disposal for abandoned member-search caches; assigned import evidence stays frozen. */
export async function disposeExpiredSearchOriginalsPage(
  db: Database,
  storage: OrderMailAttachmentStorage,
  now = new Date(),
  {
    limit = ORIGINAL_DISPOSAL_PAGE_SIZE,
    afterId = null,
  }: { limit?: number; afterId?: string | null } = {},
): Promise<OriginalDisposalPageResult> {
  const expired = await getDb(db)
    .select({ id: emailTable.id, runId: emailTable.runId })
    .from(emailTable)
    .where(
      and(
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
  let gateBusy = false;
  let lastCompletedId: string | null = afterId;
  const failures: unknown[] = [];
  const { isHouseholdWriteBusy } = await import("~/server/kernel/gate");
  for (const candidate of expired) {
    try {
      const disposed = await withTransactionDatabase(db, async (tx) => {
        await (
          await import("~/server/kernel/api")
        ).enterHouseholdGate(tx, "member", undefined, "mail");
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
        if (await clearUnrelatedOriginal(tx, email, storage)) return false;
        await getDb(tx)
          .update(emailTable)
          .set({ contentClearedAt: now })
          .where(eq(emailTable.id, email.id));
        return true;
      });
      if (disposed) cleared += 1;
      lastCompletedId = candidate.id;
    } catch (error) {
      if (isHouseholdWriteBusy(error)) {
        gateBusy = true;
        break;
      }
      failures.push(error);
      lastCompletedId = candidate.id;
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      failures
        .flatMap((error) =>
          describeErrorCauses(error).causes.map((cause) => cause.message),
        )
        .join("\n"),
    );
  const more = gateBusy || expired.length >= limit;
  return {
    cleared,
    more,
    nextAfterId: gateBusy
      ? lastCompletedId
      : more
        ? (expired.at(-1)?.id ?? null)
        : null,
    gateBusy,
  };
}

/** Expiry disposes abandoned member-search caches; assigned import evidence stays frozen. */
export async function disposeExpiredSearchOriginals(
  db: Database,
  storage: OrderMailAttachmentStorage,
  now = new Date(),
  limit = ORIGINAL_DISPOSAL_PAGE_SIZE,
) {
  return (await disposeExpiredSearchOriginalsPage(db, storage, now, { limit }))
    .cleared;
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
  });
  const orderMailId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const key = orderMailContentKey(orderMailId, attemptId);
  await reserveMailContentUpload(db, { key, attemptId });
  try {
    await withTransaction(db, async (tx) => {
      await lockMailContentUpload(tx, key);
      await putOrderMailContent(storage, key, parsedContent);
    });
    return {
      kind: "uploaded",
      orderMailId,
      key,
      rawChecksum,
      hasRetainedText: hasRetainedMailText(parsedContent),
      hasRetainedBody: hasRetainedMailBody(parsedContent),
      headers: compactOrderMailHeaders(parsedContent.headers),
    };
  } catch (error) {
    try {
      await discardMailContentUpload(db, key, storage);
    } catch {
      // SILENT: abandoned reservation will be reaped by maintenance cleanup.
    }
    throw error;
  }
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
    return await publicationTransaction(db, async (tx) => {
      await enterWriteTransaction(tx, { lane: "mail", mode: "member" });
      const [email] = await tx
        .select({
          id: emailTable.id,
          orderMailId: emailTable.orderMailId,
          mailboxId: emailTable.mailboxId,
          messageId: emailTable.messageId,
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
        await tx
          .update(emailTable)
          .set({ orderMailId: existing.id })
          .where(eq(emailTable.id, email.id));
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
      let id: string;
      if (sameChecksum && needsRestore && existing) {
        id = existing.id;
        await tx
          .update(orderMail)
          .set({
            content: null,
            contentObjectKey: staged.key,
            hasRetainedText: staged.hasRetainedText,
            hasRetainedBody: staged.hasRetainedBody,
            headers: staged.headers,
          })
          .where(eq(orderMail.id, existing.id));
        await finalizeMailContentUpload(tx, staged.key);
        await (
          await import("~/server/kernel/api")
        ).emitWrites(databaseForTransaction(tx), {
          table: orderMail,
          ids: [existing.id],
          columns: ["contentObjectKey", "hasRetainedText", "hasRetainedBody"],
        });
      } else {
        id = staged.orderMailId;
        const facts = await append(databaseForTransaction(tx), [
          evidenceRow(
            (
              await import("~/server/domains/purchase-import/repo/order-evidence")
            ).mailOriginalEvidence,
            {
              id,
              ledgerPartyId: ownerId,
              rawChecksum,
              content: null,
              contentObjectKey: staged.key,
              hasRetainedText: staged.hasRetainedText,
              hasRetainedBody: staged.hasRetainedBody,
              headers: staged.headers,
            },
          ),
        ]);
        if (!facts.some((fact) => fact.id === id))
          throw new GmailPersistenceError("Gmail mail upsert returned no id");
        await finalizeMailContentUpload(tx, staged.key);
        await assertMailSourceIdentityReady(tx, {
          id,
          ledgerPartyId: ownerId,
          mailboxId: email.mailboxId,
          messageId: email.messageId,
        });
      }
      await tx
        .update(emailTable)
        .set({ orderMailId: id })
        .where(eq(emailTable.id, email.id));
      if (id !== email.orderMailId) {
        await wakeRetainedMailClassification(databaseForTransaction(tx), {
          ledgerPartyId: ownerId,
          mailboxId: email.mailboxId,
          messageId: email.messageId,
        });
        await (
          await import("~/server/kernel/api")
        ).emitWrites(databaseForTransaction(tx), {
          table: emailTable,
          ids: [email.id],
          columns: ["orderMailId"],
        });
      }
      await recordChange(tx, { kind: "source", categories: ["email"] });
      return id;
    });
  } finally {
    if (ownedUploadKey) {
      await discardMailContentUpload(db, ownedUploadKey, contentStorage).catch(
        () => undefined,
      );
    }
  }
};

/**
 * Rows saved before part identity are keyed by Gmail's attachment id, which
 * changes on every fetch. Re-key the oldest such row of this message with the
 * same filename and type to the part, keeping its id, stored bytes and image
 * link, so a re-fetched legacy message neither duplicates the row nor stores
 * (or later attaches) its bytes twice. True when the adopted row needs no
 * fetch.
 */
const adoptLegacyAttachment = async (
  database: ReturnType<typeof getDb>,
  input: { orderMailId: string; attachment: GmailOrderMailAttachment },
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
        sql`(SELECT a.id FROM "OrderMailAttachment" a
          WHERE a."orderMailId" = ${input.orderMailId}
            AND (a."providerAttachmentId" NOT LIKE 'gmail:%' OR a."providerAttachmentId" LIKE 'gmail:me:%')
            AND a.filename = ${input.attachment.filename}
            AND a."mimeType" = ${input.attachment.mimeType}
          ORDER BY a."createdAt", a.id LIMIT 1)`,
      ),
    )
    .returning({
      pendingObjectKey: orderMailAttachment.pendingObjectKey,
      imageId: orderMailAttachment.imageId,
    });
  return Boolean(adopted?.pendingObjectKey || adopted?.imageId);
};

/** Stage only missing bytes; adoption itself remains inside the publication transaction. */
export async function attachmentHasRetainedBytes(
  db: Database,
  input: { orderMailId: string; attachment: GmailOrderMailAttachment },
) {
  const { attachment, orderMailId } = input;
  const exactPart = eq(
    orderMailAttachment.providerAttachmentId,
    attachment.sourceKey,
  );
  const [row] = await getDb(db)
    .select({
      retained: sql<boolean>`(coalesce(${orderMailAttachment.pendingObjectKey} <> '', false) or ${orderMailAttachment.imageId} is not null)`,
    })
    .from(orderMailAttachment)
    .where(
      and(
        eq(orderMailAttachment.orderMailId, orderMailId),
        or(
          exactPart,
          and(
            or(
              notLike(orderMailAttachment.providerAttachmentId, "gmail:%"),
              like(orderMailAttachment.providerAttachmentId, "gmail:me:%"),
            ),
            eq(orderMailAttachment.filename, attachment.filename),
            eq(orderMailAttachment.mimeType, attachment.mimeType),
          ),
        ),
      ),
    )
    .orderBy(
      desc(exactPart),
      asc(orderMailAttachment.createdAt),
      asc(orderMailAttachment.id),
    )
    .limit(1);
  return row?.retained ?? false;
}

/** Register only missing staged payloads before publication can PUT any bytes.
 * Reservations outlive enclosing rollbacks; unused attempts are reaped daily. */
export async function reserveGmailAttachmentUploads(
  db: Database,
  input: {
    orderMailId: string | null;
    attachments: readonly GmailOrderMailAttachment[];
    payloads: ReadonlyMap<string, string>;
  },
): Promise<ReadonlyMap<string, string>> {
  const keys = new Map<string, string>();
  for (const attachment of input.attachments) {
    if (!(attachment.dataBase64Url ?? input.payloads.get(attachment.sourceKey)))
      continue;
    if (
      input.orderMailId &&
      (await attachmentHasRetainedBytes(db, {
        orderMailId: input.orderMailId,
        attachment,
      }))
    )
      continue;
    const attemptId = crypto.randomUUID();
    const key = `${orderMailAttachmentKey(crypto.randomUUID())}/${attemptId}`;
    await reserveMailAttachmentUpload(db, { key, attemptId });
    keys.set(attachment.sourceKey, key);
  }
  return keys;
}

async function preserveExistingAttachment(
  db: Database,
  input: { orderMailId: string; attachment: GmailOrderMailAttachment },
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
    (await publicationTransaction(db, async (tx) => {
      const adopted = await adoptLegacyAttachment(tx, input);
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
  return publicationTransaction(db, async (tx) => {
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
    // New events raise kernel keys: the gate is this transaction's first lock.
    await (
      await import("~/server/kernel/api")
    ).enterHouseholdGate(
      databaseForTransaction(tx),
      "member",
      undefined,
      "mail",
    );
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
    // as saved; only rows this statement inserted are emitted. Chunks keep a
    // large history page under the bind-parameter limit.
    const inserted: string[] = [];
    for (let offset = 0; offset < rows.length; offset += EVENT_INSERT_CHUNK)
      inserted.push(
        ...(
          await tx
            .insert(orderMailEvent)
            .values(rows.slice(offset, offset + EVENT_INSERT_CHUNK))
            .onConflictDoNothing()
            .returning({ id: orderMailEvent.id })
        ).map((row) => row.id),
      );
    const saved = rows.length;
    // A new event joins its original's read-index membership.
    if (inserted.length)
      await (
        await import("~/server/kernel/api")
      ).emitWrites(databaseForTransaction(tx), {
        table: orderMailEvent,
        ids: inserted,
        columns: [],
      });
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
  async updateGoogleAccount(userId, patch: GmailAccountTokenPatch) {
    const database = getDb(db);
    const where = and(
      eq(account.userId, userId),
      eq(account.providerId, "google"),
      mailboxId ? eq(account.accountId, mailboxId) : undefined,
    );
    const [selected] = await database
      .select({ id: account.id })
      .from(account)
      .where(where)
      .orderBy(account.id)
      .limit(1);
    if (!selected)
      throw new GmailAuthorizationError(
        "The connected Google account was removed during token refresh.",
      );
    if (patch.refreshToken) {
      await database
        .update(account)
        .set({
          accessToken: patch.accessToken,
          accessTokenExpiresAt: patch.accessTokenExpiresAt,
          refreshToken: patch.refreshToken,
          updatedAt: new Date(),
        })
        .where(eq(account.id, selected.id));
      return;
    }
    await database
      .update(account)
      .set({
        accessToken: patch.accessToken,
        accessTokenExpiresAt: patch.accessTokenExpiresAt,
        updatedAt: new Date(),
      })
      .where(eq(account.id, selected.id));
  },
});
