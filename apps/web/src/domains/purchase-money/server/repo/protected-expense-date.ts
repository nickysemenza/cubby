import type { ExpenseId } from "@cubby/schemas/identifiers";
import { and, eq, ne, or } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  decisionCurrentState,
  ledgerSourceClaim,
} from "~/server/db/schema";

/**
 * True when a refund Expense's date may not follow its settlement: someone
 * edited or decided the date, or a live source claim backs the line. An audit
 * entry whose changes cannot be read counts as an edit.
 */
export async function hasProtectedRefundExpenseDate(
  db: Database,
  expenseId: ExpenseId,
): Promise<boolean> {
  const q = repositoryQueries(db);
  const [auditRows, decisionRows, claimRows] = await Promise.all([
    q
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          eq(auditLog.entityId, expenseId),
          eq(auditLog.action, "update"),
        ),
      ),
    q
      .select({ decisionId: decisionCurrentState.decisionId })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.subject, `expense:${expenseId}`),
          ne(decisionCurrentState.kind, "release"),
          or(
            eq(decisionCurrentState.field, "date"),
            eq(decisionCurrentState.slot, "date"),
          ),
        ),
      )
      .limit(1),
    q
      .select({ id: ledgerSourceClaim.id })
      .from(ledgerSourceClaim)
      .where(
        and(
          eq(ledgerSourceClaim.expenseId, expenseId),
          notDeleted(ledgerSourceClaim),
        ),
      )
      .limit(1),
  ]);
  if (decisionRows.length > 0 || claimRows.length > 0) return true;
  return auditRows.some((row) => {
    if (
      !row.changes ||
      typeof row.changes !== "object" ||
      Array.isArray(row.changes)
    ) {
      return true;
    }
    return "date" in row.changes;
  });
}
