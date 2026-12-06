import type { EmailId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  isTransaction,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  email as emailTable,
  emailClassificationObservation,
  orderMail,
} from "~/server/db/schema";
import { emailMemberClassificationSql } from "~/server/domains/email/repo/email-sql";
import { writeEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { clearMissingOriginalResearchForEmail } from "~/server/domains/email/repo/missing-original-disposition";
import {
  discardMailContentUpload,
  finalizeMailContentUpload,
  lockMailContentUpload,
  reserveMailContentUpload,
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
import { resolveOrderMailContent } from "~/server/domains/mail/repo/retained-mail";
import { retainedEmailImportContentCondition } from "~/server/domains/purchase-import/repo/email-content";
import { deleteRetiredContentKey } from "~/server/domains/purchase-import/repo/gmail/persistence";
import { recordChange } from "~/server/generic/changes/repo/change";

/** Gmail ingest's own reads and writes on Email and its retained original. */

/** The member's classification override for one Email, if any. */
export async function readMemberClassification(db: Database, emailId: EmailId) {
  const [member] = await getDb(db)
    .select({ classification: emailMemberClassificationSql() })
    .from(emailTable)
    .where(eq(emailTable.id, emailId))
    .limit(1);
  return member?.classification ?? null;
}

/** Whether an order-mail original still holds importable content. */
export async function hasRetainedOrderMailContent(
  db: Database,
  orderMailId: string,
) {
  const [original] = await getDb(db)
    .select({ id: orderMail.id })
    .from(orderMail)
    .where(
      and(eq(orderMail.id, orderMailId), retainedEmailImportContentCondition()),
    )
    .limit(1);
  return original !== undefined;
}

export type StagedRestoredOrderMailBody = {
  key: string;
  hasRetainedText: boolean;
  hasRetainedBody: boolean;
  headers: Record<string, string> | null;
};

/** Stage restored body bytes in R2 before entering the publication transaction. */
export async function prepareRestoredOrderMailBody(
  db: Database,
  input: {
    orderMailId: string;
    checksum: string;
    bodyText: string | null;
    bodyHtml: string | null;
    storage?: OrderMailContentStorage;
  },
): Promise<StagedRestoredOrderMailBody | null> {
  if (isTransaction(getDb(db))) {
    throw new Error("Restored body preparation requires a root database");
  }
  const storage = input.storage ?? productionOrderMailContentStorage;
  const [existing] = await getDb(db)
    .select({
      id: orderMail.id,
      rawChecksum: orderMail.rawChecksum,
      contentObjectKey: orderMail.contentObjectKey,
      content: orderMail.content,
      headers: orderMail.headers,
      hasRetainedBody: orderMail.hasRetainedBody,
    })
    .from(orderMail)
    .where(
      and(
        eq(orderMail.id, input.orderMailId),
        eq(orderMail.rawChecksum, input.checksum),
        eq(orderMail.hasRetainedBody, false),
      ),
    )
    .limit(1);
  if (!existing) return null;
  const current = await resolveOrderMailContent(existing, storage);
  const merged = {
    ...current,
    bodyText: input.bodyText,
    bodyHtml: input.bodyHtml,
  };
  const attemptId = crypto.randomUUID();
  const key = orderMailContentKey(input.orderMailId, attemptId);
  await reserveMailContentUpload(db, { key, attemptId });
  try {
    await withTransaction(db, async (tx) => {
      await lockMailContentUpload(tx, key);
      await putOrderMailContent(storage, key, merged);
    });
    return {
      key,
      hasRetainedText: hasRetainedMailText(merged),
      hasRetainedBody: hasRetainedMailBody(merged),
      headers: existing.headers ?? compactOrderMailHeaders(merged.headers),
    };
  } catch (error) {
    await discardMailContentUpload(db, key, storage).catch(() => undefined);
    throw error;
  }
}

/** Fill absent body bytes for the locked, unchanged original and keep its identity. */
export async function restoreMissingOrderMailBody(
  db: Database,
  input: {
    emailId: EmailId;
    orderMailId: string;
    checksum: string;
    staged: StagedRestoredOrderMailBody;
    storage?: OrderMailContentStorage;
  },
) {
  const storage = input.storage ?? productionOrderMailContentStorage;
  return withTransaction(db, async (tx) => {
    const { enterHouseholdGate, emitWrites } =
      await import("~/server/kernel/api");
    const transaction = databaseForTransaction(tx);
    await enterHouseholdGate(transaction, "member", undefined, "mail");
    const [existing] = await tx
      .select({
        id: orderMail.id,
        contentObjectKey: orderMail.contentObjectKey,
      })
      .from(orderMail)
      .where(
        and(
          eq(orderMail.id, input.orderMailId),
          eq(orderMail.rawChecksum, input.checksum),
          eq(orderMail.hasRetainedBody, false),
        ),
      )
      .for("update")
      .limit(1);
    if (!existing) return null;
    await lockMailContentUpload(tx, input.staged.key);
    const retiredKey = existing.contentObjectKey;
    const [restored] = await tx
      .update(orderMail)
      .set({
        content: null,
        contentObjectKey: input.staged.key,
        hasRetainedText: input.staged.hasRetainedText,
        hasRetainedBody: input.staged.hasRetainedBody,
        headers: input.staged.headers,
        ...(retiredKey
          ? {
              pendingDeleteKeys: sql`array_append(${orderMail.pendingDeleteKeys}, ${retiredKey})`,
            }
          : {}),
      })
      .where(eq(orderMail.id, existing.id))
      .returning({ id: orderMail.id });
    if (!restored) return null;
    await finalizeMailContentUpload(tx, input.staged.key);
    if (retiredKey) {
      await runAfterCommit(transaction, async (committedDb) =>
        deleteRetiredContentKey(committedDb, storage, {
          id: restored.id,
          key: retiredKey,
        }),
      );
    }
    await emitWrites(transaction, {
      table: orderMail,
      ids: [restored.id],
      columns: ["contentObjectKey", "hasRetainedText", "hasRetainedBody"],
    });
    await writeEmailStateWhere(
      tx,
      { contentClearedAt: null, searchExpiresAt: null },
      eq(emailTable.id, input.emailId),
    );
    await clearMissingOriginalResearchForEmail(
      databaseForTransaction(tx),
      input.emailId,
    );
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return restored.id;
  });
}

/** A republished original is retained again. */
export async function restoreOrderMailContent(
  db: Database,
  orderMailId: string,
) {
  await withTransaction(db, async (tx) => {
    await tx
      .update(emailTable)
      .set({ contentClearedAt: null })
      .where(eq(emailTable.orderMailId, orderMailId));
    await recordChange(tx, { kind: "source", categories: ["email"] });
  });
}

/** Routing can describe a later retrieval while Email retains its first observation. */
export async function hasStoredClassificationForChecksum(
  db: Database,
  email: typeof emailTable.$inferSelect,
  checksum: string,
): Promise<boolean> {
  const [observation] = await getDb(db)
    .select({ id: emailClassificationObservation.id })
    .from(emailClassificationObservation)
    .where(
      and(
        eq(emailClassificationObservation.emailId, email.id),
        eq(emailClassificationObservation.checksum, checksum),
        sql`${emailClassificationObservation.classification} is not distinct from ${email.classification}`,
        sql`${emailClassificationObservation.stage} is not distinct from ${email.classificationStage}`,
        sql`${emailClassificationObservation.reason} is not distinct from ${email.classificationReason}`,
        sql`${emailClassificationObservation.classificationVersion} is not distinct from ${email.classificationVersion}`,
      ),
    )
    .limit(1);
  return observation !== undefined;
}
