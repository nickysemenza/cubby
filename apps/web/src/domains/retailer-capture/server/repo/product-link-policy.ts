import { sql } from "drizzle-orm";

import { memberHoldsProductLink } from "~/domains/expense/server/repo/product-link-hold";
import {
  compareNetQuantities,
  extractNetQuantities,
} from "~/domains/product/server/repo/product-identity-variant-guards";
import { expenseCatalogPolicySql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { expense } from "~/server/db/schema";
import { liveWaiver } from "~/server/generic/data-quality/repo/sql";

/** A quality expectation alone cannot reopen a member's Product decision.
 * Use the same live check for Capture suggestions and automatic writes. */
export function captureCatalogPolicySql() {
  return sql<boolean | null>`CASE
    WHEN ${liveWaiver("expense", "expense_product_resolution", expense)} OR ${memberHoldsProductLink} THEN NULL
    ELSE ${expenseCatalogPolicySql("Expense")} END`;
}

export function captureProductExpectedSql() {
  return sql<boolean>`((${captureCatalogPolicySql()}) IS TRUE)`;
}

export function conflictingPackageSizes(line: string, catalog: string) {
  return (
    compareNetQuantities(
      extractNetQuantities([line]),
      extractNetQuantities([catalog]),
    ) === "different"
  );
}
