import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  parseEntityId,
  type ExpenseId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import type { ExpenseSpendingCategoryResolutionDraft } from "~/domains/expense/server/repo/expense-category-resolution";
import {
  expenseJointAllocationSql,
  expenseSelectionIdsSql,
  type ExpenseIdSelection,
} from "~/domains/expense/server/repo/expense-project-allocation";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  derivedSink,
  type DerivedPublishOptions,
} from "~/server/generic/derived/repo/compute";

const BROAD_SHARE_TABLES = [
  {
    compute: "table:Project",
    columns: ["parentProjectId", "defaultTrade", "deletedAt"],
    insertBroad: true,
  },
  {
    compute: "table:SpendingCategory",
    columns: ["deletedAt", "groupOnly"],
    insertBroad: false,
  },
] as const;

const SHARE_VENDOR_COLUMNS = [
  "spendingProfile",
  "defaultSpendingCategoryId",
  "deletedAt",
] as const;

const SHARE_PRODUCT_CATEGORY_COLUMNS = [
  "parentId",
  "spendingCategoryMode",
  "spendingCategoryId",
  "feature",
  "deletedAt",
] as const;

/** Matches `packages/schemas/src/entity-definitions/16-expense.entity.ts` (`recursive: { maxDepth: 4 }`). */
const SHARE_PRODUCT_CATEGORY_MAX_DEPTH = 4;

const SHARE_EXPENSE_COLUMNS = [
  "purchaseId",
  "projectId",
  "productId",
  "spendingCategoryId",
  "lineKind",
  "trade",
  "costType",
  "costMinor",
  "deletedAt",
] as const;

const SHARE_PURCHASE_COLUMNS = [
  "defaultProjectId",
  "defaultTrade",
  "vendorId",
  "spendingCategoryId",
  "spendingCategoryOrigin",
  "deletedAt",
] as const;

const SHARE_PRODUCT_COLUMNS = ["categoryId", "deletedAt"] as const;

const dirtyMatchesColumns = (
  alias: string,
  columns: readonly string[],
): SQL => {
  const a = sql.identifier(alias);
  return sql`(${a}.op <> ${sqlEnumConstant(derivedWriteOpSchema, "update")} OR ${a}.columns IS NULL OR EXISTS (SELECT 1 FROM unnest(${a}.columns) AS col WHERE col = ANY(${textArrayParam(columns)})))`;
};

const dirtyMatchesNarrowWrite = (
  alias: string,
  columns: readonly string[],
): SQL => {
  const a = sql.identifier(alias);
  return sql`(${a}.op = ${sqlEnumConstant(derivedWriteOpSchema, "delete")} OR (${a}.op = ${sqlEnumConstant(derivedWriteOpSchema, "update")} AND (${a}.columns IS NULL OR EXISTS (SELECT 1 FROM unnest(${a}.columns) AS col WHERE col = ANY(${textArrayParam(columns)})))))`;
};

const broadShareDirtyConditionSql = (): SQL =>
  sql.join(
    [
      sql`d.compute = 'sweep:expense.shares'`,
      sql`(d.compute IN ('table:Expense', 'table:Purchase', 'table:Product', 'table:Vendor', 'table:ProductCategory') AND d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid)`,
      sql`(d.compute IN ('table:Vendor', 'table:ProductCategory') AND d.op = ${sqlEnumConstant(derivedWriteOpSchema, "delete")})`,
      ...BROAD_SHARE_TABLES.map(
        (entry) =>
          sql`(d.compute = ${entry.compute} AND ${(entry.insertBroad ? dirtyMatchesColumns : dirtyMatchesNarrowWrite)("d", entry.columns)})`,
      ),
    ],
    sql` OR `,
  );

/**
 * Deterministic primary-key suffix per share row within an Expense:
 * principals and unclassified lines emit 1 row; adjustments emit 1 row per
 * eligible principal (or 1 fallback row when no principal supplies weight).
 */
const expenseShareRowKeySql = (alias = "a"): SQL => {
  const a = sql.identifier(alias);
  return sql`CASE
    WHEN ${a}.basis = ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.principal)} THEN 'p:' || ${a}."expenseId"::text
    WHEN ${a}.basis = ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.unclassified)} THEN 'u:' || ${a}."expenseId"::text
    WHEN ${a}."principalExpenseId" IS NOT NULL THEN 'a:' || ${a}."principalExpenseId"::text
    ELSE 'a:default'
  END`;
};

/**
 * The Expenses whose stored rows a refresh of `expenseIds` replaces: the given
 * ones plus every sibling on their Purchases, soft-deleted ones included. An
 * exhaustive pass visits each live sibling on its own page but never lists a
 * soft-deleted one, so there only the soft-deleted siblings are added.
 */
export const refreshedExpenseIdsSql = (
  expenseIds: readonly ExpenseId[],
  { exhaustivePass = false }: DerivedPublishOptions = {},
): SQL => sql`
  SELECT unnest(${uuidArrayParam(expenseIds)}) AS id
  UNION
  SELECT sibling.id
  FROM "Expense" sibling
  WHERE sibling."purchaseId" IN (
      SELECT target."purchaseId"
      FROM "Expense" target
      WHERE target.id = ANY(${uuidArrayParam(expenseIds)})
        AND target."purchaseId" IS NOT NULL
    )
    ${exhaustivePass ? sql`AND sibling."deletedAt" IS NOT NULL` : sql``}`;

/**
 * Recompute and materialize `"ExpenseShare"` rows for every Expense in the
 * given set plus, outside an exhaustive pass, all sibling Expenses sharing
 * their Purchases. Either way every live sibling is read as an allocation
 * input, and soft-deleted Expenses have their stored shares removed.
 */
export async function refreshExpenseShares(
  db: Database | DrizzleTransaction,
  expenseIds: readonly string[],
  options: DerivedPublishOptions = {},
): Promise<void> {
  const uniqueIds = [...new Set(expenseIds)].map((id) =>
    parseEntityId("expense", id),
  );
  if (uniqueIds.length === 0) return;

  const q = unwrapDb(db);
  const replaced = await q.execute<{ id: string }>(
    refreshedExpenseIdsSql(uniqueIds, options),
  );
  const replacedIds = replaced.rows.map((r) => parseEntityId("expense", r.id));
  const computedIds = options.exhaustivePass ? uniqueIds : replacedIds;

  await q.execute(sql`
    WITH desired AS MATERIALIZED (
      SELECT
        a."expenseId",
        ${expenseShareRowKeySql("a")} AS "rowKey",
        a."purchaseId",
        a."principalExpenseId",
        a."projectId",
        a."spendingCategoryId",
        a."productCategoryId",
        a."productCategoryRemainder",
        a.trade,
        a."costType",
        a.basis,
        a.incomplete,
        a."categoryIncomplete",
        a."sourceCents"::bigint AS "sourceCents",
        a."attributedCents"::bigint AS "attributedCents"
      FROM (${expenseJointAllocationSql(computedIds)}) a
    ),
    deleted AS (
      DELETE FROM "ExpenseShare" s
      WHERE s."expenseId" = ANY(${uuidArrayParam(replacedIds)})
        AND NOT EXISTS (
          SELECT 1
          FROM desired d
          WHERE d."expenseId" = s."expenseId"
            AND d."rowKey" = s."rowKey"
        )
    )
    INSERT INTO "ExpenseShare" (
      "expenseId", "rowKey", "purchaseId", "principalExpenseId",
      "projectId", "spendingCategoryId", "productCategoryId", "productCategoryRemainder",
      trade, "costType", basis, incomplete, "categoryIncomplete",
      "sourceCents", "attributedCents", "updatedAt"
    )
    SELECT
      d."expenseId",
      d."rowKey",
      d."purchaseId",
      d."principalExpenseId",
      d."projectId",
      d."spendingCategoryId",
      d."productCategoryId",
      d."productCategoryRemainder",
      d.trade,
      d."costType",
      d.basis,
      d.incomplete,
      d."categoryIncomplete",
      d."sourceCents",
      d."attributedCents",
      now()
    FROM desired d
    ON CONFLICT ("expenseId", "rowKey") DO UPDATE SET
      "purchaseId" = EXCLUDED."purchaseId",
      "principalExpenseId" = EXCLUDED."principalExpenseId",
      "projectId" = EXCLUDED."projectId",
      "spendingCategoryId" = EXCLUDED."spendingCategoryId",
      "productCategoryId" = EXCLUDED."productCategoryId",
      "productCategoryRemainder" = EXCLUDED."productCategoryRemainder",
      trade = EXCLUDED.trade,
      "costType" = EXCLUDED."costType",
      basis = EXCLUDED.basis,
      incomplete = EXCLUDED.incomplete,
      "categoryIncomplete" = EXCLUDED."categoryIncomplete",
      "sourceCents" = EXCLUDED."sourceCents",
      "attributedCents" = EXCLUDED."attributedCents",
      "updatedAt" = EXCLUDED."updatedAt"
    WHERE (
      "ExpenseShare"."purchaseId",
      "ExpenseShare"."principalExpenseId",
      "ExpenseShare"."projectId",
      "ExpenseShare"."spendingCategoryId",
      "ExpenseShare"."productCategoryId",
      "ExpenseShare"."productCategoryRemainder",
      "ExpenseShare".trade,
      "ExpenseShare"."costType",
      "ExpenseShare".basis,
      "ExpenseShare".incomplete,
      "ExpenseShare"."categoryIncomplete",
      "ExpenseShare"."sourceCents",
      "ExpenseShare"."attributedCents"
    ) IS DISTINCT FROM (
      EXCLUDED."purchaseId",
      EXCLUDED."principalExpenseId",
      EXCLUDED."projectId",
      EXCLUDED."spendingCategoryId",
      EXCLUDED."productCategoryId",
      EXCLUDED."productCategoryRemainder",
      EXCLUDED.trade,
      EXCLUDED."costType",
      EXCLUDED.basis,
      EXCLUDED.incomplete,
      EXCLUDED."categoryIncomplete",
      EXCLUDED."sourceCents",
      EXCLUDED."attributedCents"
    )
  `);
}

/** Recompute `"ExpenseShare"` rows for all Expenses belonging to the given Purchases. */
export async function refreshExpenseSharesForPurchases(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<void> {
  const uniqueIds = [...new Set(purchaseIds)];
  if (uniqueIds.length === 0) return;
  const rows = await unwrapDb(db).execute<{ id: string }>(sql`
    SELECT e.id::text AS id
    FROM "Expense" e
    WHERE e."purchaseId" = ANY(${uuidArrayParam(uniqueIds)})
  `);
  if (rows.rows.length === 0) return;
  await refreshExpenseShares(
    db,
    rows.rows.map((r) => parseEntityId("expense", r.id)),
  );
}

/**
 * `storedOrLive` joint-allocation reader: serves materialized `"ExpenseShare"`
 * rows for fresh Purchases and unions an ID-scoped live computation strictly
 * for Purchases/Expenses currently dirty in `"DerivedDirtyTarget"` or missing
 * materialization. Preview drafts always run live. A stored share does not
 * say whether its category is a suggestion, so a read that asks also computes
 * the shares that have a category but are still open.
 */
export function expenseSharesStoredOrLiveSql(
  expenseIds?: ExpenseIdSelection,
  draft?: ExpenseSpendingCategoryResolutionDraft,
  dimensions: {
    categories?: boolean;
    productCategories?: boolean;
    trades?: boolean;
    projects?: boolean;
    principals?: boolean;
    suggested?: boolean;
  } = {},
): SQL {
  const {
    categories = true,
    productCategories = categories,
    trades = categories,
    projects = true,
    suggested = false,
  } = dimensions;
  if (draft !== undefined) {
    return expenseJointAllocationSql(expenseIds, draft, dimensions);
  }
  const requestedCte = expenseIds
    ? sql`requested_ids AS MATERIALIZED (${expenseSelectionIdsSql(expenseIds)}),`
    : sql``;
  const requestedFilter = expenseIds
    ? sql`AND e.id IN (SELECT id FROM requested_ids)`
    : sql``;
  const storedFilter = expenseIds
    ? sql`AND s."expenseId" IN (SELECT id FROM requested_ids)`
    : sql``;

  return sql`
    WITH RECURSIVE ${requestedCte} dirty_broad AS MATERIALIZED (
      SELECT EXISTS (
        SELECT 1 FROM "DerivedDirtyTarget" d
        WHERE ${broadShareDirtyConditionSql()}
      ) AS is_broad
    ), dirty_product_categories AS MATERIALIZED (
      SELECT d."entityId" AS id, 0 AS depth
      FROM "DerivedDirtyTarget" d
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:ProductCategory'
        AND d."entityId" <> ${DERIVED_BROAD_ENTITY_ID}::uuid
        AND ${dirtyMatchesColumns("d", SHARE_PRODUCT_CATEGORY_COLUMNS)}
      UNION
      SELECT pc.id, dpc.depth + 1
      FROM dirty_product_categories dpc
      JOIN "ProductCategory" pc ON pc."parentId" = dpc.id
      WHERE dpc.depth < ${sql.raw(String(SHARE_PRODUCT_CATEGORY_MAX_DEPTH))}
    ), dirty_direct_expenses AS MATERIALIZED (
      SELECT e.id
      FROM "Expense" e
      WHERE (SELECT is_broad FROM dirty_broad)
        AND ${notDeleted("e")}
        ${requestedFilter}
      UNION
      SELECT e.id
      FROM "Expense" e
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND ${notDeleted("e")}
        ${requestedFilter}
        AND NOT EXISTS (SELECT 1 FROM "ExpenseShare" s WHERE s."expenseId" = e.id)
      UNION
      SELECT d."entityId" AS id
      FROM "DerivedDirtyTarget" d
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND (
          d.compute = 'expense.shares'
          OR (d.compute = 'table:Expense' AND ${dirtyMatchesColumns("d", SHARE_EXPENSE_COLUMNS)})
        )
      UNION
      SELECT e.id
      FROM "DerivedDirtyTarget" d
      JOIN "Expense" e ON e."purchaseId" = d."entityId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Purchase'
        AND ${dirtyMatchesColumns("d", SHARE_PURCHASE_COLUMNS)}
      UNION
      SELECT e.id
      FROM "DerivedDirtyTarget" d
      JOIN "Expense" e ON e."productId" = d."entityId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Product'
        AND ${dirtyMatchesColumns("d", SHARE_PRODUCT_COLUMNS)}
      UNION
      SELECT e.id
      FROM "DerivedDirtyTarget" d
      JOIN "Purchase" p ON p."vendorId" = d."entityId"
      JOIN "Expense" e ON e."purchaseId" = p.id
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Vendor'
        AND ${dirtyMatchesColumns("d", SHARE_VENDOR_COLUMNS)}
      UNION
      SELECT e.id
      FROM dirty_product_categories dpc
      JOIN "Product" pr ON pr."categoryId" = dpc.id
      JOIN "Expense" e ON e."productId" = pr.id
      WHERE NOT (SELECT is_broad FROM dirty_broad)
    ), dirty_purchases AS MATERIALIZED (
      SELECT DISTINCT e."purchaseId"
      FROM dirty_direct_expenses de
      JOIN "Expense" e ON e.id = de.id
      WHERE e."purchaseId" IS NOT NULL
      UNION
      SELECT DISTINCT NULLIF(val, '')::uuid AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Expense'
        AND NULLIF(val, '') IS NOT NULL
    ), all_dirty_ids AS MATERIALIZED (
      SELECT id FROM (
        SELECT e.id
        FROM dirty_direct_expenses de
        JOIN "Expense" e ON e.id = de.id AND ${notDeleted("e")}
        UNION
        SELECT sibling.id
        FROM "Expense" sibling
        WHERE ${notDeleted("sibling")}
          AND sibling."purchaseId" IN (SELECT "purchaseId" FROM dirty_purchases)
        ${
          suggested
            ? sql`UNION
        SELECT open_share."expenseId" FROM "ExpenseShare" open_share
        JOIN "Expense" e ON e.id = open_share."expenseId" AND ${notDeleted("e")}
        WHERE open_share."categoryIncomplete" AND open_share."spendingCategoryId" IS NOT NULL
          ${expenseIds ? sql`AND open_share."expenseId" IN (SELECT id FROM requested_ids)` : sql``}`
            : sql``
        }
      ) expanded
      ${expenseIds ? sql`WHERE expanded.id IN (SELECT id FROM requested_ids)` : sql``}
    )
    SELECT
      s."expenseId",
      s."purchaseId",
      s."principalExpenseId",
      ${projects ? sql`s."projectId"` : sql`NULL::uuid`} AS "projectId",
      ${projects ? sql`p.shortcode` : sql`NULL::text`} AS "projectShortcode",
      ${projects ? sql`p.name` : sql`NULL::text`} AS "projectName",
      ${productCategories ? sql`s."productCategoryId"` : sql`NULL::uuid`} AS "productCategoryId",
      ${productCategories ? sql`pc.shortcode` : sql`NULL::text`} AS "productCategoryShortcode",
      ${productCategories ? sql`pc.name` : sql`NULL::text`} AS "productCategoryName",
      ${productCategories ? sql`s."productCategoryRemainder"` : sql`NULL::text`} AS "productCategoryRemainder",
      ${categories ? sql`s."spendingCategoryId"` : sql`NULL::uuid`} AS "spendingCategoryId",
      ${categories ? sql`c.shortcode` : sql`NULL::text`} AS "spendingCategoryShortcode",
      ${categories ? sql`c.name` : sql`NULL::text`} AS "spendingCategoryName",
      s."sourceCents"::text AS "sourceCents",
      s."attributedCents"::text AS "attributedCents",
      s.basis,
      s.incomplete,
      ${categories ? sql`s."categoryIncomplete"` : sql`true`} AS "categoryIncomplete",
      ${suggested ? sql`false` : sql`NULL::boolean`} AS suggested,
      ${trades ? sql`s.trade` : sql`NULL::text`} AS trade,
      s."costType"
    FROM "ExpenseShare" s
    JOIN "Expense" e ON e.id = s."expenseId" AND ${notDeleted("e")}
    ${projects ? sql`LEFT JOIN "Project" p ON p.id = s."projectId" AND ${notDeleted("p")}` : sql``}
    ${productCategories ? sql`LEFT JOIN "ProductCategory" pc ON pc.id = s."productCategoryId" AND ${notDeleted("pc")}` : sql``}
    ${categories ? sql`LEFT JOIN "SpendingCategory" c ON c.id = s."spendingCategoryId" AND ${notDeleted("c")}` : sql``}
    WHERE NOT (SELECT is_broad FROM dirty_broad)
      AND NOT EXISTS (SELECT 1 FROM all_dirty_ids d WHERE d.id = s."expenseId")
      ${storedFilter}
    UNION ALL
    SELECT live.*
    FROM (${expenseJointAllocationSql({ select: sql`SELECT id FROM all_dirty_ids` }, undefined, dimensions)}) live
    WHERE EXISTS (SELECT 1 FROM all_dirty_ids)
  `;
}

export const expenseSharesSink = derivedSink({
  preparationBatchSize: 200,
  prepare: async (_db, ids) => ids,
  publish: async (tx, ids, _prepared, _followUpLimit, options) => {
    await refreshExpenseShares(tx, ids, options);
  },
});
