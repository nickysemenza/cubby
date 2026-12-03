import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { FieldResolution } from "@cubby/schemas/field-resolution";
import { vendorSpendingProfile } from "@cubby/schemas/spending-classification";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { type CategoryStockTracking } from "~/server/db/computed/product-category-sql";
import { inventoryEntry } from "~/server/db/generated/entity-table-definitions.gen";
import { notDeleted } from "~/server/db/helpers/predicates";
import { related } from "~/server/db/helpers/related";
import { product } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { effectiveExpenseSpendingCategorySql } from "~/server/domains/expense/repo/expense-category-resolution";

/**
 * ADR 0013: a record's own stock-tracking decision wins; otherwise the
 * nearest category decision above it applies; with neither it is undecided.
 * One shape for a Product (fallback: its category's effective decision) and a
 * Product or Spending Category (fallback: its nearest deciding ancestor).
 */
export const resolveStockTrackingField = (
  stored: boolean | null,
  fallback: CategoryStockTracking | null,
  ownSource: string,
  sourceKind: "productCategory" | "spendingCategory" = "productCategory",
): FieldResolution => {
  const fallbackValue = fallback?.value ?? null;
  const fallbackSource =
    fallback?.id && fallbackValue !== null
      ? {
          entityKind: sourceKind,
          entityId: fallback.id,
          name: fallback.name,
        }
      : null;
  return {
    mode: stored === null ? "inherit" : "explicit",
    storedValue: stored,
    value: stored ?? fallbackValue,
    fallbackValue,
    source: stored !== null ? ownSource : (fallback?.name ?? "undecided"),
    sourceEntity: stored === null ? fallbackSource : null,
    fallbackSource,
    evaluation:
      fallback?.evaluation ??
      (fallbackSource
        ? [{ ...fallbackSource, value: fallbackValue, assigned: true }]
        : []),
    matchesFallback: stored !== null && stored === fallbackValue,
    canReset: stored !== null,
  };
};

/**
 * An undecided Product bought on this Purchase is not stock: every one of its
 * live principal lines resolves to a not-tracked spending category, or, with
 * no category decision, the Purchase's Vendor is a food retailer.
 */
const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const foodRetail = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.food_retail,
);
const undecidedArrivalQuietSql = (
  purchaseId: SQLWrapper,
  productId: SQL,
): SQL => sql`(
  EXISTS (
    SELECT 1 FROM "Expense" arrival_line
    WHERE arrival_line."purchaseId" = ${purchaseId}
      AND arrival_line."productId" = ${productId}
      AND arrival_line."lineKind" = ${principalLine}
      AND ${notDeleted("arrival_line")}
  ) AND NOT EXISTS (
    SELECT 1 FROM "Expense" arrival_line
    JOIN "Purchase" arrival_purchase ON arrival_purchase.id = arrival_line."purchaseId"
    LEFT JOIN "Vendor" arrival_vendor ON arrival_vendor.id = arrival_purchase."vendorId"
      AND ${notDeleted("arrival_vendor")}
    WHERE arrival_line."purchaseId" = ${purchaseId}
      AND arrival_line."productId" = ${productId}
      AND arrival_line."lineKind" = ${principalLine}
      AND ${notDeleted("arrival_line")}
      AND ${notDeleted("arrival_purchase")}
      AND COALESCE(
        ${effectiveFieldSql("spendingCategory", "stockTracked", { id: effectiveExpenseSpendingCategorySql("arrival_line") })},
        CASE WHEN arrival_vendor."spendingProfile" = ${foodRetail} THEN false END
      ) IS DISTINCT FROM false
  )
)`;

/** A reported arrival needs either its product lines or receipt of their stock. */
export function purchaseReceivingPendingSql(purchaseId: SQLWrapper) {
  const productLines = sql`FROM "Expense" arrival_expense
    WHERE arrival_expense."purchaseId" = ${purchaseId}
      AND arrival_expense."productId" IS NOT NULL
      AND ${notDeleted("arrival_expense")}`;
  const outstanding = related(
    product,
    (lineProduct) => sql`${lineProduct.id} = arrival_expense."productId"`,
  )
    .where((lineProduct) => {
      const tracking = effectiveFieldSql("product", "stockTracked", {
        id: lineProduct.id,
      });
      const stocked = related(
        inventoryEntry,
        (entry) => sql`${entry.productId} = ${lineProduct.id}`,
      ).exists();
      return sql`${tracking} IS DISTINCT FROM false
        AND NOT (${tracking} IS NULL AND ${undecidedArrivalQuietSql(purchaseId, lineProduct.id)})
        AND NOT ${stocked}`;
    })
    .exists();
  return sql<boolean>`(
    NOT EXISTS (SELECT 1 ${productLines})
    OR EXISTS (SELECT 1 ${productLines} AND ${outstanding})
  )`;
}
