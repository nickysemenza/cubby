import { decisionChannel } from "@cubby/schemas/field-provenance";
import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { and, sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { expense, purchase } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadExpenseQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const EXPENSE_QUALITY_RULES_VERSION = 7;

/**
 * Every physical SQL column of `"Purchase"` read by `loadExpenseQualityRecords`
 * (`expenseDerivedReadSql("categories")`, `expenseProductExpectedSql`,
 * `purchaseItemizationExpectationSql`, `purchaseHasItemizationSql`,
 * `liveWaiver`, `entityDisplayImagePresenceSql`).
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

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);

/**
 * Expense quality reads `Decision` only through `purchaseHasItemizationSql`
 * (`acceptedOrdersBoundToSql` / `reimport-purchase` / `line-record:*` bindings).
 * Ordinary field-assignment Decisions (e.g. `notes`, `displayLabel`,
 * `defaultOutingId`) do not affect Expense quality.
 */
const expenseDecisionDirtyPredicate = (alias: string): SQL => {
  const w = sql.identifier(alias);
  return sql`(
    ${w}.op <> ${sqlEnumConstant(derivedWriteOpSchema, derivedWriteOpSchema.enum.insert)}
    OR ${w}."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL}
    OR ${w}.previous IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM "Decision" dq_dec WHERE dq_dec.id = ${w}."entityId")
    OR EXISTS (
      SELECT 1 FROM "Decision" dq_dec
      WHERE dq_dec.id = ${w}."entityId"
        AND dq_dec.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND (
          (jsonb_typeof(dq_dec.value) = 'object' AND dq_dec.value ? 'purchaseId')
          OR dq_dec.field = 'reimport-purchase'
          OR dq_dec.slot LIKE 'line-record:%'
        )
    )
  )`;
};

type ExpenseQualityRecord = Awaited<
  ReturnType<typeof loadExpenseQualityRecords>
>[number];
const observed = qualityCheck.observed<ExpenseQualityRecord>;
const when = qualityCheck.when<ExpenseQualityRecord>;

export const expenseChecks = defineStoredEntityChecks({
  entity: "expense",
  table: expense,
  rulesVersion: EXPENSE_QUALITY_RULES_VERSION,
  load: loadExpenseQualityRecords,
  watchedColumns: {
    Purchase: EXPENSE_QUALITY_WATCHED_PURCHASE_COLUMNS,
    Vendor: EXPENSE_QUALITY_WATCHED_VENDOR_COLUMNS,
  },
  dirtyPredicates: {
    Decision: expenseDecisionDirtyPredicate,
  },
  checks: {
    expense_label: observed((r) => r.name.trim().length > 0),
    expense_receipt_role: when(
      (r) => !r.future,
      observed((r) => r.lineKind !== "unclassified"),
    ),
    // Planned lines and unpriced itemization/foreign lines whose money is
    // accounted for elsewhere may have null USD cost. Zero is a recorded cost.
    expense_cost: when(
      (r) => !r.future && !r.costAccountedElsewhere,
      observed((r) => r.cost !== null),
    ),
    expense_spending_category: when(
      (r) => !r.future,
      observed((r) => !r.categoryMissing),
    ),
    // Mirrors the order's `purchase_itemization` check for live, non-future
    // principal lines. Any Purchase with a live Expense cannot be
    // `awaitingOrderDetails` (that notice rule applies only to empty Purchases).
    expense_itemization: when(
      (r) =>
        !r.future &&
        r.lineKind === "principal" &&
        r.purchaseItemizationExpected,
      observed((r) => r.productId !== null || r.purchaseItemized),
    ),
    // Zero-cost discards and free/conveyed ledger entries have no vendor purchase.
    expense_purchase: when(
      (r) => !r.future && r.lineKind === "principal" && r.cost !== 0,
      observed((r) => r.purchaseId !== null),
    ),
    // Only merchandise expected by the domain policy feeds the unit ledger.
    expense_quantity: when(
      (r) => !r.future && r.productExpected,
      observed((r) => r.productQuantity !== null),
    ),
    expense_quantity_sign: when(
      (r) => !r.future && r.productQuantity !== null,
      observed(
        (r) =>
          r.productQuantity! > 0 ||
          (r.productQuantity! < 0 && (r.cost === null || r.cost <= 0)) ||
          (r.productQuantity === 0 && r.cost !== null && r.cost < 0),
      ),
    ),
    expense_product_resolution: when(
      (r) => r.productExpected,
      observed((r) => r.productId !== null),
    ),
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
