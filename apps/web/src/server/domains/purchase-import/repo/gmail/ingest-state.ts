import type { EmailId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  email as emailTable,
  emailClassificationObservation,
  orderMail,
} from "~/server/db/schema";
import { emailMemberClassificationSql } from "~/server/domains/email/repo/email-sql";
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
