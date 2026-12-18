import { sql } from "drizzle-orm";

import { memberHoldsProductLink } from "~/domains/expense/server/repo/product-link-hold";
import { expenseProductExpectedSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { expense } from "~/server/db/schema";
import { liveWaiver } from "~/server/generic/data-quality/repo/sql";

/** A quality expectation alone cannot reopen a member's Product decision.
 * Use the same live check for Capture suggestions and automatic writes. */
export function captureProductExpectedSql() {
  return sql<boolean>`(${expenseProductExpectedSql("Expense")}
    AND NOT ${liveWaiver("expense", "expense_product_resolution", expense)}
    AND NOT ${memberHoldsProductLink})`;
}
