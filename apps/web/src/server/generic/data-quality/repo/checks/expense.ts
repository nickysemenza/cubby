import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { expense, purchase } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadExpenseQualityCheckHooks } from "~/server/entity-kernel/plugins";
import {
  atMost,
  filled,
  not,
  over,
  present,
  under,
} from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

import { purchaseAssignmentDirtySql } from "./purchase-assignment-dirty";

/** Bump when the rules or their declared scoring metadata change. */
const EXPENSE_QUALITY_RULES_VERSION = 7;

/**
 * Every physical SQL column of `"Purchase"` read by `loadExpenseQualityRecords`
 * (`expenseDerivedReadSql("categories")`, `expenseProductExpectedSql`,
 * `purchaseItemizationExpectationSql`, `purchaseHasItemizationSql`, and
 * `purchaseHasPrimaryDocumentSql`).
 */
const EXPENSE_QUALITY_WATCHED_PURCHASE_COLUMNS = [
  "deletedAt",
  "vendorId",
  "itemizationExpectation",
  "spendingCategoryId",
  "spendingCategoryOrigin",
  "defaultProjectId",
  "defaultTrade",
] as const;

/**
 * Every physical SQL column of `"Vendor"` read by `loadExpenseQualityRecords`
 * (including `spendingProfile`, `defaultSpendingCategoryId`,
 * `itemizationExpectation`, and `orderEvidence`).
 */
const EXPENSE_QUALITY_WATCHED_VENDOR_COLUMNS = [
  "deletedAt",
  "name",
  "spendingProfile",
  "defaultSpendingCategoryId",
  "itemizationExpectation",
  "orderEvidence",
] as const;

export const expenseChecks = defineStoredEntityChecks({
  entity: "expense",
  table: expense,
  rulesVersion: EXPENSE_QUALITY_RULES_VERSION,
  load: loadExpenseQualityRecords,
  watchedColumns: {
    Purchase: EXPENSE_QUALITY_WATCHED_PURCHASE_COLUMNS,
    Vendor: EXPENSE_QUALITY_WATCHED_VENDOR_COLUMNS,
  },
  /**
   * Expense quality reads `Decision` only through `purchaseHasItemizationSql`
   * (`acceptedOrdersBoundToSql` / `reimport-purchase` / `line-record:*` bindings).
   * Ordinary field-assignment Decisions (e.g. `notes`, `displayLabel`,
   * `defaultOutingId`) do not affect Expense quality.
   */
  dirtyPredicates: {
    Decision: purchaseAssignmentDirtySql,
  },
  facts: {
    future: "planned",
    lineKind: "line type",
    costAccountedElsewhere: "covered elsewhere",
    categoryMissing: "missing a category",
  },
  checks: {
    expense_label: { pass: { name: filled } },
    expense_receipt_role: {
      when: { future: false },
      pass: { lineKind: not("unclassified") },
    },
    // Planned lines and unpriced itemization/foreign lines whose money is
    // accounted for elsewhere may have null USD cost. Zero is a recorded cost.
    expense_cost: {
      when: { future: false, costAccountedElsewhere: false },
      pass: { cost: present },
    },
    expense_spending_category: {
      when: { future: false },
      pass: { categoryMissing: false },
    },
    // Mirrors the order's `purchase_itemization` check for live, non-future
    // principal lines. Any Purchase with a live Expense cannot be
    // `awaitingOrderDetails` (that notice rule applies only to empty Purchases).
    expense_itemization: {
      when: {
        future: false,
        lineKind: "principal",
        purchaseItemizationExpected: true,
      },
      pass: { any: [{ productId: present }, { purchaseItemized: true }] },
    },
    // Zero-cost discards and free/conveyed ledger entries have no vendor purchase.
    expense_purchase: {
      when: { future: false, lineKind: "principal", cost: not(0) },
      pass: { purchaseId: present },
    },
    // Only merchandise expected by the domain policy feeds the unit ledger.
    expense_quantity: {
      when: { future: false, productExpected: true },
      pass: { productQuantity: present },
    },
    expense_quantity_sign: {
      when: { future: false, productQuantity: present },
      pass: {
        any: [
          { productQuantity: over(0) },
          {
            productQuantity: under(0),
            any: [{ cost: null }, { cost: atMost(0) }],
          },
          { productQuantity: 0, cost: under(0) },
        ],
      },
    },
    expense_product_resolution: {
      when: { productExpected: true },
      pass: { productId: present },
    },
  },
});

async function loadExpenseQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const {
    expenseDerivedReadSql,
    expenseProductExpectedSql,
    purchaseHasItemizationSql,
    purchaseHasPrimaryDocumentSql,
    purchaseItemizationExpectationSql,
    unpricedForeignExpenseSql,
  } = await loadExpenseQualityCheckHooks();
  // Resolve allocations and inherited category policy for this page only. The
  // domain owners retain sibling weighting, rounding and ancestor precedence.
  const categories = sql`(SELECT "expenseId",
    bool_or("spendingCategoryId" IS NULL OR incomplete) AS missing
    FROM (${expenseDerivedReadSql("categories", {
      expenseIds: uuidArrayParam(ids),
    })}) category_share GROUP BY "expenseId") quality_category`;
  const rows = await unwrapDb(db)
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      name: expense.name,
      future: expense.future,
      lineKind: expense.lineKind,
      purchaseId: expense.purchaseId,
      cost: expenseCostDollarsSql(),
      costAccountedElsewhere: sql<boolean>`${unpricedForeignExpenseSql({
        id: sql`${expense.id}`,
        purchaseId: sql`${expense.purchaseId}`,
        lineKind: sql`${expense.lineKind}`,
        cost: sql`${expense.cost}`,
      })}`,
      productQuantity: expense.productQuantity,
      productId: expense.productId,
      categoryMissing: sql<boolean>`coalesce(quality_category.missing, true)`,
      productExpected: sql<boolean>`${expenseProductExpectedSql("Expense")}`,
    })
    .from(expense)
    .leftJoin(categories, sql`quality_category."expenseId" = ${expense.id}`)
    .where(
      and(
        notDeleted(expense),
        sql`${expense.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );

  // Evaluate order-level itemization once per distinct Purchase referenced by
  // live, non-future principal lines in this batch, reusing the same SQL
  // predicates as `purchase_itemization` without inflating the Expense plan.
  const targetPurchases = new Map<string, boolean>();
  for (const row of rows) {
    if (row.future || row.lineKind !== "principal" || !row.purchaseId) continue;
    targetPurchases.set(
      row.purchaseId,
      (targetPurchases.get(row.purchaseId) ?? false) || row.productId === null,
    );
  }
  const purchaseState = new Map<
    string,
    { expected: boolean; itemized: boolean }
  >();
  if (targetPurchases.size > 0) {
    const purchaseIds = [...targetPurchases.keys()];
    const needsItemizationIds = purchaseIds.filter((id) =>
      targetPurchases.get(id),
    );
    const required = sqlEnumConstant(
      itemizationExpectation,
      itemizationExpectation.enum.required,
    );
    const evaluated = await unwrapDb(db).execute<{
      purchaseId: string;
      expected: boolean;
      itemized: boolean;
    }>(
      sql`SELECT "Purchase".id::text AS "purchaseId",
          policy.expected,
          ${
            needsItemizationIds.length > 0
              ? sql`CASE
            WHEN policy.expected
              AND "Purchase".id = ANY(${uuidArrayParam(needsItemizationIds)})
            THEN ${purchaseHasItemizationSql("Purchase")}
            ELSE false
          END`
              : sql`false`
          } AS itemized
        FROM "Purchase"
        CROSS JOIN LATERAL (
          SELECT (${purchaseHasPrimaryDocumentSql("Purchase")}
                  OR ${purchaseItemizationExpectationSql("Purchase")} = ${required}) AS expected
        ) policy
        WHERE ${notDeleted(purchase)}
          AND "Purchase".id = ANY(${uuidArrayParam(purchaseIds)})`,
      "objects",
    );
    for (const item of evaluated) {
      purchaseState.set(item.purchaseId, {
        expected: item.expected,
        itemized: item.itemized,
      });
    }
  }
  return rows.map((row) => {
    const order = row.purchaseId
      ? purchaseState.get(row.purchaseId)
      : undefined;
    return {
      ...row,
      purchaseItemizationExpected: order?.expected ?? false,
      purchaseItemized: order?.itemized ?? false,
    };
  });
}
