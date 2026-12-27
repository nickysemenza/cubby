import type { RunId } from "@cubby/schemas/identifiers";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { and, eq, inArray, sql } from "drizzle-orm";

import { failOperationsForRun } from "~/domains/run/server/repo/run-operation";
import type { Database, DrizzleTransaction } from "~/server/db";
import { databaseForTransaction, getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";

import { reconcileReleasedMail } from "./mail-run-kernel";
import { holdCancelledMailRunSources } from "./mail-run-membership";
import { finishEmptyMailRun } from "./mail-run-settlement";

export async function findReceiptRepairRun(db: Database, parentRunId: RunId) {
  const [child] = await getDb(db)
    .select()
    .from(run)
    .where(
      and(
        eq(run.parentRunId, parentRunId),
        eq(run.purpose, "mail_import"),
        sql`${run.input} ? 'receiptRepair'`,
      ),
    )
    .limit(1);
  return child;
}

/** Settle the booking even when the parent lost its commit answer. Otherwise
 * stop the claim while preserving the original and the operation receipts. */
export async function closeReceiptRepairRuns(
  tx: DrizzleTransaction,
  parentRunId: RunId,
) {
  const db = databaseForTransaction(tx);
  const children = await tx
    .select({ id: run.id, generation: run.dispatchEventId })
    .from(run)
    .where(
      and(
        eq(run.parentRunId, parentRunId),
        eq(run.purpose, "mail_import"),
        sql`${run.input} ? 'receiptRepair'`,
        inArray(run.status, [...ACTIVE_RUN_STATUSES]),
        notDeleted(run),
      ),
    );
  for (const { id, generation } of children) {
    if (generation) await finishEmptyMailRun(db, id, generation);
    const now = new Date();
    const [closed] = await tx
      .update(run)
      .set({
        status: "needs_review",
        endedAt: now,
        updatedAt: now,
        auditedAt: now,
      })
      .where(and(eq(run.id, id), inArray(run.status, [...ACTIVE_RUN_STATUSES])))
      .returning({ id: run.id });
    if (!closed) continue;
    await failOperationsForRun(
      tx,
      id,
      "The investigation ended before this receipt was verified.",
    );
    await reconcileReleasedMail(
      tx,
      id,
      await holdCancelledMailRunSources(tx, id),
    );
  }
}
