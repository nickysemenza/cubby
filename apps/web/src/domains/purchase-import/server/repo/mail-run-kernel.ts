import type { RunId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, or } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { runAfterCommit, getDb } from "~/server/db/helpers/core";
import { email } from "~/server/db/schema";

// Include both released Emails and those already unsettled before the Run
// ended. Reconcile after commit to avoid taking Email advisory locks while
// holding membership row locks. A successor may now own the Email.
export async function reconcileReleasedMail(
  tx: DrizzleTransaction,
  runId: RunId,
  changed: readonly { id: typeof email.$inferSelect.id }[],
) {
  await runAfterCommit(tx, async (db) => {
    const stale = await getDb(db)
      .select({ id: email.id })
      .from(email)
      .where(
        and(
          or(
            eq(email.runId, runId),
            inArray(
              email.id,
              changed.map((row) => row.id),
            ),
          ),
          eq(email.latestOutcome, "importing"),
        ),
      )
      .orderBy(email.id);
    if (!stale.length) return;
    const { reconcileEmail } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- every Run's host loads this file, and only a Mail release reconciles.
      await import("~/domains/email/server/repo/reconcile-email");
    for (const row of stale) await reconcileEmail(db, row.id);
  });
}
