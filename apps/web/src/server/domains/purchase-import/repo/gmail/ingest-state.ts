import type { EmailId } from "@cubby/schemas/identifiers";
import { and, eq, not, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { databaseForTransaction } from "~/server/db/helpers/core";
import {
  email as emailTable,
  emailClassificationObservation,
  orderMail,
} from "~/server/db/schema";
import { emailMemberClassificationSql } from "~/server/domains/email/repo/email-sql";
import { writeEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { clearMissingOriginalResearchForEmail } from "~/server/domains/email/repo/missing-original-disposition";
import { retainedEmailImportContentCondition } from "~/server/domains/purchase-import/repo/email-content";
import { reconcileDeferredEmailState } from "~/server/domains/purchase-import/repo/gmail/admitted-source";
import { recordChange } from "~/server/generic/changes/repo/change";

/** Gmail ingest's own reads and writes on Email and its retained original. */

/** The member's classification override for one Email, if any. */
export async function readMemberClassification(db: Database, emailId: EmailId) {
  await reconcileDeferredEmailState(db);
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

/** Fill absent body bytes for the locked, unchanged original and keep its identity. */
export async function restoreMissingOrderMailBody(
  db: Database,
  input: {
    emailId: EmailId;
    orderMailId: string;
    checksum: string;
    bodyText: string | null;
    bodyHtml: string | null;
  },
) {
  return withTransaction(db, async (tx) => {
    const { enterHouseholdGate, emitWrites } =
      await import("~/server/kernel/api");
    const transaction = databaseForTransaction(tx);
    await enterHouseholdGate(transaction);
    const [restored] = await tx
      .update(orderMail)
      .set({
        content: sql`${orderMail.content} || jsonb_build_object(
          'bodyText', ${input.bodyText}::text, 'bodyHtml', ${input.bodyHtml}::text)`,
      })
      .where(
        and(
          eq(orderMail.id, input.orderMailId),
          eq(orderMail.rawChecksum, input.checksum),
          not(hasTextSql(sql`${orderMail.content}->>'bodyText'`)),
          not(hasTextSql(sql`${orderMail.content}->>'bodyHtml'`)),
        ),
      )
      .returning({ id: orderMail.id });
    if (!restored) return null;
    await emitWrites(transaction, {
      table: orderMail,
      ids: [restored.id],
      columns: ["content"],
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
