import { eq, ne, sql } from "drizzle-orm";

import { expenseProductExpectedSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { expense } from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";
import { liveWaiver } from "~/server/generic/data-quality/repo/sql";

/** A quality expectation alone cannot reopen a member's Product decision.
 * Use the same live check for Capture suggestions and automatic writes. */
export function captureProductExpectedSql() {
  return sql<boolean>`(${expenseProductExpectedSql("Expense")}
    AND NOT ${liveWaiver("expense", "expense_product_resolution", expense)}
    AND NOT EXISTS (
      SELECT FROM ${decisionCurrentState}
      WHERE ${decisionCurrentState.subject} = 'expense:' || ${expense.id}::text
        AND ${eq(decisionCurrentState.channel, "assignment")}
        AND ${eq(decisionCurrentState.slot, "productId")}
        AND ${eq(decisionCurrentState.actorKind, "member")}
        AND ${ne(decisionCurrentState.kind, "release")}
    ))`;
}
