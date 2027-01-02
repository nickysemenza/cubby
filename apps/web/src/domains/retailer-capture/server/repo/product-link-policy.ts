import { sql } from "drizzle-orm";

import { memberHoldsProductLink } from "~/domains/expense/server/repo/product-link-hold";
import {
  compareNetQuantities,
  extractNetQuantities,
} from "~/domains/product/server/policy/product-identity-variant-guards";
import { expenseCatalogPolicySql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { expense } from "~/server/db/schema";
import { liveWaiver } from "~/server/generic/data-quality/repo/sql";

/** A quality expectation alone cannot reopen a member's Product decision.
 * Use the same live check for Capture suggestions and automatic writes. */
export function captureCatalogPolicySql(held = memberHoldsProductLink) {
  return sql<boolean | null>`CASE
    WHEN ${liveWaiver("expense", "expense_product_resolution", expense)} OR ${held} THEN NULL
    ELSE ${expenseCatalogPolicySql("Expense")} END`;
}

export function captureProductExpectedSql(held = memberHoldsProductLink) {
  return sql<boolean>`((${captureCatalogPolicySql(held)}) IS TRUE)`;
}

/** Explicit receipt repair can link verified optional goods. */
export function captureReceiptProductEligibleSql(
  held = memberHoldsProductLink,
) {
  return sql<boolean>`((${captureCatalogPolicySql(held)}) IS NOT NULL)`;
}

export function conflictingPackageSizes(line: string, catalog: string) {
  return (
    compareNetQuantities(
      extractNetQuantities([line]),
      extractNetQuantities([catalog]),
    ) === "different"
  );
}
