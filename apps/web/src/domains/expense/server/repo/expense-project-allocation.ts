import {
  expenseEconomicRoleSchema,
  expenseProductCategoryRemainderSchema,
  type CostType,
  type ExpenseProductCategoryRemainder,
} from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type {
  ExpenseId,
  ProjectId,
  ProductCategoryId,
  PurchaseId,
  SpendingCategoryId,
} from "@cubby/schemas/identifiers";
import type { Trade } from "@cubby/schemas/project";
import {
  spendingCategoryAllocationSchema,
  type SpendingCategoryAllocation,
} from "@cubby/schemas/spending-classification";
import { sql, type SQL } from "drizzle-orm";

import {
  effectiveExpenseSpendingCategoriesSql,
  purchaseDefaultSpendingCategorySql,
  spendingCategoryCatalogSql,
  type ExpenseSpendingCategoryResolutionDraft,
} from "~/domains/expense/server/repo/expense-category-resolution";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam, columnArrayParam } from "~/server/db/helpers/query";
import { requestedIdsSql } from "~/server/generic/list/repo/declared-filters";

import { principalExpenseInheritanceSql } from "./expense-inheritance";

/** SQL arrays retain legacy correlated callers; relational selections expose
 * cardinality to the planner instead of hiding a whole ledger in an InitPlan. */
export type ExpenseIdRelation = { select: SQL };
export type ExpenseIdSelection = readonly ExpenseId[] | SQL | ExpenseIdRelation;

export const expenseSelectionConditionSql = (
  id: SQL,
  selection: ExpenseIdSelection,
): SQL =>
  "select" in selection
    ? sql`${id} IN (${selection.select})`
    : sql`${id} = ANY(${uuidArrayParam(selection)})`;

export const expenseSelectionIdsSql = (selection: ExpenseIdSelection): SQL =>
  "select" in selection
    ? selection.select
    : sql`SELECT unnest(${uuidArrayParam(selection)}) AS id`;

const allocationBasis = spendingCategoryAllocationSchema.shape.basis.enum;
export type ExpenseProjectAllocationBasis = SpendingCategoryAllocation["basis"];

/** Positive principals carry adjustments, else refunds do. Known all-zero
 * principals share them evenly; any unpriced principal keeps the default. */
export const eligiblePrincipalWeightSql = sql`(d.has_positive AND f.cost_cents > 0)
  OR (NOT d.has_positive AND d.has_negative AND f.cost_cents < 0)
  OR (NOT d.has_positive AND NOT d.has_negative
    AND NOT coalesce(d.has_unpriced_principal, false) AND f.cost_cents = 0)`;

/** Negative non-discount adjustments (refunded tax, shipping, fees) follow
 * negative (returned/cancelled) principals on mixed purchases when present, so
 * refund adjustments attribute to the returned item(s) rather than retained
 * positive items. */
export const refundAdjustmentUsesNegativePrincipalsSql = (
  expenseAlias: string,
  directionAlias = "d",
): SQL =>
  sql`coalesce(${sql.identifier(expenseAlias)}."costMinor" < 0, false) AND ${sql.identifier(expenseAlias)}."lineKind" <> ${expenseLineKindSchema.enum.discount} AND coalesce(${sql.identifier(directionAlias)}.has_positive, false) AND coalesce(${sql.identifier(directionAlias)}.has_negative, false)`;

export type ExpenseProjectAllocationRow = {
  expenseId: ExpenseId;
  purchaseId: PurchaseId | null;
  projectId: ProjectId | null;
  projectShortcode: string | null;
  projectName: string | null;
  sourceCents: bigint | null;
  attributedCents: bigint | null;
  basis: ExpenseProjectAllocationBasis;
  incomplete: boolean;
};

export type ExpenseJointAllocationRow = ExpenseProjectAllocationRow & {
  principalExpenseId: ExpenseId | null;
  spendingCategoryId: SpendingCategoryId | null;
  spendingCategoryShortcode: string | null;
  spendingCategoryName: string | null;
  categoryIncomplete: boolean;
  /** The category is only a saved AI suggestion. Null unless the read asks. */
  suggested: boolean | null;
  productCategoryId: ProductCategoryId | null;
  productCategoryShortcode: string | null;
  productCategoryName: string | null;
  productCategoryRemainder: ExpenseProductCategoryRemainder | null;
  /** The share's trade and cost type: its principal's, unless the adjustment
   * names its own trade. A share with no principal keeps a null trade and the
   * adjustment's own cost type. Trade is null on a project-only read. */
  trade: Trade | null;
  costType: CostType;
};

type RawCents = {
  sourceCents: string | number | null;
  attributedCents: string | number | null;
};

export type RawAllocationRow<T> = Omit<T, keyof RawCents> & RawCents;

export function decodeAllocationCents<Row extends RawCents>({
  sourceCents,
  attributedCents,
  ...row
}: Row) {
  return {
    ...row,
    sourceCents: sourceCents === null ? null : BigInt(sourceCents),
    attributedCents: attributedCents === null ? null : BigInt(attributedCents),
  };
}

/**
 * Round shared adjustments once per principal line, before grouping dimensions.
 * All live siblings supply the denominator; ledger filters only select final
 * rows. The stable principal ID breaks remainder ties independently of mutable
 * Project/category assignments. ID-scoped reads first select complete purchases.
 *
 * Reads that group shares by dimension pass `principals: false`. A purchase
 * whose principals all share one set of dimensions then weighs them as one
 * line with a null `principalExpenseId`: largest remainder gives that group
 * the whole adjustment either way, so grouped totals are unchanged.
 */
export const expenseJointAllocationSql = (
  expenseIds?: ExpenseIdSelection,
  draft?: ExpenseSpendingCategoryResolutionDraft,
  {
    categories = true,
    productCategories = categories,
    trades = categories,
    projects = true,
    principals = true,
    suggested = false,
    actualVendorPrincipalsOnly = false,
  }: {
    categories?: boolean;
    productCategories?: boolean;
    trades?: boolean;
    projects?: boolean;
    principals?: boolean;
    /** Say which shares rest on a saved AI suggestion. */
    suggested?: boolean;
    /** Keep planned purchases and reimbursements out of confirmed vendor shares. */
    actualVendorPrincipalsOnly?: boolean;
  } = {},
): SQL => {
  const inherited = principalExpenseInheritanceSql("e", "live_purchase");
  const positiveOnlyNegativeAdjustment = sql`e."costMinor" < 0 AND e."lineKind" <> ${expenseLineKindSchema.enum.discount} AND coalesce(d.has_positive, false) AND NOT coalesce(d.has_negative, false)`;
  const singleSpendingCategory = sql`NOT coalesce(d.has_unpriced_principal, false) AND NOT coalesce(d.has_unclassified, false) AND NOT coalesce(d.has_null_spending_category, false) AND coalesce(d.distinct_spending_categories, 0) = 1`;
  const singleProductCategory = sql`NOT coalesce(d.has_unpriced_principal, false) AND NOT coalesce(d.has_unclassified, false) AND NOT coalesce(d.has_null_product_category, false) AND coalesce(d.distinct_product_categories, 0) = 1`;
  return sql`
  WITH ${
    expenseIds
      ? sql`selected_expense AS (
    SELECT target."id", target."purchaseId" FROM "Expense" target
    WHERE ${notDeleted("target")} AND ${expenseSelectionConditionSql(sql`target."id"`, expenseIds)}
  ),`
      : sql``
  } principal_input AS (
    SELECT e.id, e."purchaseId", e."projectId", e."productId", e."spendingCategoryId",
      e."lineKind", e.trade, e."costType", e."costMinor"
    FROM ${
      expenseIds
        ? sql`(
      SELECT sibling.* FROM "Expense" sibling
      WHERE ${notDeleted("sibling")}
        AND sibling."purchaseId" IN (SELECT "purchaseId" FROM selected_expense)
      UNION ALL
      SELECT standalone.* FROM "Expense" standalone
      WHERE ${notDeleted("standalone")} AND standalone."purchaseId" IS NULL
        AND standalone."id" IN (SELECT "id" FROM selected_expense)
    )`
        : sql`"Expense"`
    } e
    WHERE ${notDeleted("e")} AND e."lineKind" = ${expenseLineKindSchema.enum.principal}
    ${actualVendorPrincipalsOnly ? sql`AND ${sql.raw(actualExpenseSql("e"))} AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}` : sql``}
  ), ${
    categories
      ? sql`principal_categories AS (
    ${effectiveExpenseSpendingCategoriesSql(sql`principal_input`, draft)}
  ),`
      : sql``
  } principal_fact AS (
    SELECT e."id" AS "expenseId", e."purchaseId",
      ${projects ? inherited.projectId : sql`NULL::uuid`} AS "projectId",
      ${
        // Resolve policy with set-based joins across the selected principals.
        // Reads without a category projection or scope omit its resolution.
        categories
          ? sql`principal_categories."spendingCategoryId"`
          : sql`NULL::uuid`
      } AS "spendingCategoryId",
      ${categories ? sql`principal_categories.suggested` : sql`false`} AS category_suggested,
      ${productCategories ? sql`live_product_category.id` : sql`NULL::uuid`} AS "productCategoryId",
      ${
        productCategories
          ? sql`CASE
        WHEN e."productId" IS NULL THEN ${expenseProductCategoryRemainderSchema.enum.productless}
        WHEN live_product.id IS NULL THEN ${expenseProductCategoryRemainderSchema.enum.deleted_product}
        WHEN live_product."categoryId" IS NULL THEN ${expenseProductCategoryRemainderSchema.enum.uncategorized_product}
        WHEN live_product_category.id IS NULL THEN ${expenseProductCategoryRemainderSchema.enum.deleted_category}
        ELSE NULL END`
          : sql`NULL::text`
      } AS "productCategoryRemainder",
      ${trades ? inherited.trade : sql`NULL::text`} AS trade,
      e."costType"::text AS "costType",
      e."costMinor" AS cost_cents,
      live_purchase."id" IS NOT NULL AS live_purchase,
      EXISTS (SELECT 1 FROM "Expense" unknown_role
        WHERE unknown_role."purchaseId" = e."purchaseId"
          AND ${notDeleted("unknown_role")}
          AND unknown_role."lineKind" = ${expenseLineKindSchema.enum.unclassified}) AS has_unclassified
    FROM principal_input e
    ${categories ? sql`LEFT JOIN principal_categories ON principal_categories."expenseId"=e.id` : sql``}
    ${
      productCategories
        ? sql`LEFT JOIN "Product" live_product
      ON live_product.id = e."productId" AND ${notDeleted("live_product")}
    LEFT JOIN "ProductCategory" live_product_category
      ON live_product_category.id = live_product."categoryId" AND ${notDeleted("live_product_category")}`
        : sql``
    }
    LEFT JOIN "Purchase" live_purchase
      ON live_purchase."id" = e."purchaseId" AND ${notDeleted("live_purchase")}
    ${projects || trades ? inherited.joins : sql``}
  ), purchase_direction AS (
    SELECT "purchaseId", coalesce(bool_or(cost_cents > 0), false) AS has_positive,
      coalesce(bool_or(cost_cents < 0), false) AS has_negative,
      bool_or(cost_cents IS NULL) AS has_unpriced_principal,
      coalesce(bool_or(has_unclassified), false) AS has_unclassified,
      coalesce(bool_or(category_suggested), false) AS has_suggested_category,
      ${
        categories
          ? sql`count(DISTINCT "spendingCategoryId") AS distinct_spending_categories,
      coalesce(bool_or("spendingCategoryId" IS NULL), false) AS has_null_spending_category`
          : sql`0::bigint AS distinct_spending_categories,
      true AS has_null_spending_category`
      },
      ${
        productCategories
          ? sql`count(DISTINCT "productCategoryId") AS distinct_product_categories,
      coalesce(bool_or("productCategoryId" IS NULL), false) AS has_null_product_category`
          : sql`0::bigint AS distinct_product_categories,
      true AS has_null_product_category`
      }
    FROM principal_fact WHERE live_purchase GROUP BY "purchaseId"
  ), principal_weight AS (
    SELECT f."purchaseId", false AS for_refund,
      f."expenseId" AS "principalExpenseId",
      f."projectId", f."spendingCategoryId", f.category_suggested, f."productCategoryId", f."productCategoryRemainder", f.trade, f."costType",
      CASE WHEN d.has_negative AND NOT d.has_positive THEN ${allocationBasis.refund} ELSE ${allocationBasis.positive} END::text AS basis,
      greatest(abs(f.cost_cents), 1)::bigint AS weight
    FROM principal_fact f JOIN purchase_direction d USING ("purchaseId")
    WHERE ${eligiblePrincipalWeightSql}
    UNION ALL
    SELECT f."purchaseId", true AS for_refund,
      f."expenseId" AS "principalExpenseId",
      f."projectId", f."spendingCategoryId", f.category_suggested, f."productCategoryId", f."productCategoryRemainder", f.trade, f."costType",
      ${allocationBasis.refund}::text AS basis,
      greatest(abs(f.cost_cents), 1)::bigint AS weight
    FROM principal_fact f JOIN purchase_direction d USING ("purchaseId")
    WHERE d.has_positive AND d.has_negative AND f.cost_cents < 0
  ), ${
    principals
      ? sql``
      : sql`principal_group AS (
    SELECT "purchaseId", for_refund, "projectId", "spendingCategoryId", category_suggested, "productCategoryId", "productCategoryRemainder", trade, "costType", basis,
      -- numeric like the window denominator: summed cents can exceed bigint.
      sum(weight) AS weight, count(*) OVER (PARTITION BY "purchaseId", for_refund) AS groups
    FROM principal_weight
    GROUP BY "purchaseId", for_refund, "projectId", "spendingCategoryId", category_suggested, "productCategoryId", "productCategoryRemainder", trade, "costType", basis
  ),`
  } fallback_weight AS (
    SELECT p."id" AS "purchaseId", false AS for_refund,
      NULL::uuid AS "principalExpenseId",
      ${projects ? sql`default_project."id"` : sql`NULL::uuid`} AS "projectId",
      -- With no item line to follow, adjustments read the order's own category
      -- under the same rules item lines use, as they read its default project.
      ${categories ? purchaseDefaultSpendingCategorySql("p", draft) : sql`NULL::uuid`} AS "spendingCategoryId",
      false AS category_suggested,
      NULL::uuid AS "productCategoryId", ${expenseProductCategoryRemainderSchema.enum.no_principal}::text AS "productCategoryRemainder",
      NULL::text AS trade, NULL::text AS "costType",
      ${allocationBasis.default}::text AS basis, 1::bigint AS weight
    FROM "Purchase" p ${
      projects
        ? sql`LEFT JOIN "Project" default_project
      ON default_project."id" = p."defaultProjectId" AND ${notDeleted("default_project")}`
        : sql``
    }
    WHERE ${notDeleted("p")}
      ${expenseIds ? sql`AND p."id" IN (SELECT "purchaseId" FROM selected_expense)` : sql``}
      AND NOT EXISTS (SELECT 1 FROM principal_weight w WHERE w."purchaseId" = p."id" AND NOT w.for_refund)
  ), weights AS (
    ${
      principals
        ? sql`SELECT * FROM principal_weight`
        : sql`SELECT * FROM principal_weight
      WHERE ("purchaseId", for_refund) IN (SELECT "purchaseId", for_refund FROM principal_group WHERE groups > 1)
    UNION ALL
    SELECT "purchaseId", for_refund, NULL::uuid AS "principalExpenseId", "projectId",
      "spendingCategoryId", category_suggested, "productCategoryId", "productCategoryRemainder", trade, "costType", basis, weight
    FROM principal_group WHERE groups = 1`
    }
    UNION ALL SELECT * FROM fallback_weight
  ), adjustment_seed AS (
    SELECT e."id" AS "expenseId", e."purchaseId", w."principalExpenseId",
      ${projects ? sql`CASE WHEN p."id" IS NULL THEN standalone_project."id" ELSE w."projectId" END` : sql`NULL::uuid`} AS "projectId",
      CASE
        WHEN ${positiveOnlyNegativeAdjustment} AND NOT (${singleSpendingCategory}) THEN NULL
        ELSE w."spendingCategoryId"
      END AS "spendingCategoryId",
      -- A refund takes the one category every line shares, so a suggestion on
      -- any line, even one without a weight, leaves the refund open too.
      coalesce(w.category_suggested, false)
        OR coalesce(d.has_suggested_category AND ${positiveOnlyNegativeAdjustment}, false) AS category_suggested,
      -- Incomplete item evidence leaves ancillary Product identity unknown;
      -- existing weights still conserve the same cents across the other axes.
      CASE WHEN ${positiveOnlyNegativeAdjustment} AND NOT (${singleProductCategory})
        THEN NULL
        WHEN d.has_unpriced_principal OR d.has_unclassified THEN NULL
        ELSE w."productCategoryId" END AS "productCategoryId",
      CASE WHEN ${positiveOnlyNegativeAdjustment} AND NOT (${singleProductCategory})
        THEN ${expenseProductCategoryRemainderSchema.enum.unknown_refund}
        WHEN d.has_unpriced_principal OR d.has_unclassified THEN ${expenseProductCategoryRemainderSchema.enum.unknown_allocation}
        ELSE coalesce(w."productCategoryRemainder",
          CASE WHEN w."productCategoryId" IS NULL THEN ${expenseProductCategoryRemainderSchema.enum.no_principal} END)
        END AS "productCategoryRemainder",
      -- A trade typed onto the adjustment claims the whole charge at the
      -- adjustment's own cost type; otherwise each share follows its principal.
      -- A share with no principal to follow keeps no trade but the
      -- adjustment's own cost type.
      CASE WHEN e."trade" IS NOT NULL THEN e."trade"::text ELSE w.trade END AS trade,
      CASE WHEN e."trade" IS NOT NULL OR w."costType" IS NULL THEN e."costType"::text
        ELSE w."costType" END AS "costType",
      coalesce(w.basis, ${allocationBasis.default}) AS basis, coalesce(w.weight, 1::bigint) AS weight,
      e."costMinor" AS source_cents,
      sum(coalesce(w.weight, 1::bigint)) OVER (PARTITION BY e."id") AS total_weight,
      coalesce(d.has_unpriced_principal, false) AS has_unpriced_principal,
      coalesce(d.has_unclassified, false) AS has_unclassified
    FROM "Expense" e LEFT JOIN "Purchase" p
      ON p."id" = e."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN purchase_direction d ON d."purchaseId" = p."id"
    LEFT JOIN weights w ON w."purchaseId" = p."id"
      AND w.for_refund = (${refundAdjustmentUsesNegativePrincipalsSql("e", "d")})
    ${
      projects
        ? sql`LEFT JOIN "Project" standalone_project
      ON standalone_project."id" = e."projectId" AND ${notDeleted("standalone_project")}`
        : sql``
    }
    WHERE ${notDeleted("e")} AND e."lineKind" NOT IN (${expenseLineKindSchema.enum.principal}, ${expenseLineKindSchema.enum.unclassified})
      ${expenseIds ? sql`AND e."id" IN (SELECT "id" FROM selected_expense)` : sql``}
  ), adjustment_floor AS (
    SELECT *,
      floor(abs(source_cents)::numeric * weight::numeric / total_weight)::bigint AS base_cents,
      mod(abs(source_cents)::numeric * weight::numeric, total_weight) AS fractional_rank
    FROM adjustment_seed
  ), adjustment_ranked AS (
    SELECT *, sum(base_cents) OVER (PARTITION BY "expenseId") AS assigned_cents,
      row_number() OVER (PARTITION BY "expenseId"
        ORDER BY fractional_rank DESC NULLS LAST, "principalExpenseId" ASC NULLS LAST) AS remainder_rank
    FROM adjustment_floor
  ), allocated AS (
    SELECT f."expenseId", f."purchaseId", f."expenseId" AS "principalExpenseId",
      f."projectId", f."spendingCategoryId", f."productCategoryId", f."productCategoryRemainder", f.trade, f."costType", f.cost_cents AS source_cents,
      f.cost_cents AS attributed_cents, ${allocationBasis.principal}::text AS basis,
      f.cost_cents IS NULL OR coalesce(d.has_unclassified, false) AS incomplete,
      -- A category that is only an AI suggestion is still open for review.
      f."spendingCategoryId" IS NULL OR f.category_suggested OR coalesce(d.has_unclassified, false) AS category_incomplete,
      f.category_suggested
    FROM principal_fact f LEFT JOIN purchase_direction d USING ("purchaseId")
    UNION ALL
    SELECT e."id" AS "expenseId", e."purchaseId", NULL::uuid AS "principalExpenseId",
      NULL::uuid AS "projectId", NULL::uuid AS "spendingCategoryId",
      NULL::uuid AS "productCategoryId", ${expenseProductCategoryRemainderSchema.enum.unclassified}::text AS "productCategoryRemainder",
      NULL::text AS trade, e."costType"::text AS "costType",
      e."costMinor" AS source_cents,
      e."costMinor" AS attributed_cents,
      ${expenseLineKindSchema.enum.unclassified}::text AS basis, true AS incomplete, true AS category_incomplete,
      false AS category_suggested
    FROM "Expense" e
    WHERE ${notDeleted("e")} AND e."lineKind" = ${expenseLineKindSchema.enum.unclassified}
      ${expenseIds ? sql`AND e."id" IN (SELECT "id" FROM selected_expense)` : sql``}
    UNION ALL
    SELECT r."expenseId", r."purchaseId", r."principalExpenseId", r."projectId", r."spendingCategoryId",
      r."productCategoryId", r."productCategoryRemainder", r.trade, r."costType", r.source_cents, CASE WHEN r.source_cents IS NULL THEN NULL ELSE
        sign(r.source_cents) * (r.base_cents + CASE
          WHEN r.remainder_rank <= abs(r.source_cents) - r.assigned_cents THEN 1 ELSE 0 END)
      END::bigint AS attributed_cents, r.basis,
      r.source_cents IS NULL OR r.basis = ${allocationBasis.default} OR r.has_unpriced_principal OR r.has_unclassified AS incomplete,
      r."spendingCategoryId" IS NULL OR r.category_suggested OR r.has_unpriced_principal OR r.has_unclassified
        -- Unresolved roles are read from principals, so an order with none
        -- checks them directly before its own category counts as complete.
        OR (r.basis = ${allocationBasis.default} AND EXISTS (SELECT 1 FROM "Expense" unknown_role
          WHERE unknown_role."purchaseId" = r."purchaseId" AND ${notDeleted("unknown_role")}
            AND unknown_role."lineKind" = ${expenseLineKindSchema.enum.unclassified}))
        AS category_incomplete, r.category_suggested
    FROM adjustment_ranked r
  )
  SELECT a."expenseId", a."purchaseId", a."principalExpenseId", a."projectId",
    ${projects ? sql`p."shortcode"` : sql`NULL::text`} AS "projectShortcode", ${projects ? sql`p."name"` : sql`NULL::text`} AS "projectName",
    ${productCategories ? sql`a."productCategoryId"` : sql`NULL::uuid`} AS "productCategoryId", ${productCategories ? sql`pc.shortcode` : sql`NULL::text`} AS "productCategoryShortcode", ${productCategories ? sql`pc.name` : sql`NULL::text`} AS "productCategoryName",
    ${productCategories ? sql`a."productCategoryRemainder"` : sql`NULL::text`} AS "productCategoryRemainder",
    a."spendingCategoryId", ${categories ? sql`c."shortcode"` : sql`NULL::text`} AS "spendingCategoryShortcode", ${categories ? sql`c."name"` : sql`NULL::text`} AS "spendingCategoryName",
    a.source_cents::text AS "sourceCents", a.attributed_cents::text AS "attributedCents",
    a.basis, a.incomplete, a.category_incomplete AS "categoryIncomplete",
    ${suggested ? sql`a.category_suggested AND a."spendingCategoryId" IS NOT NULL` : sql`NULL::boolean`} AS suggested,
    ${trades ? sql`a.trade` : sql`NULL::text`} AS trade, a."costType"
  FROM allocated a
  ${projects ? sql`LEFT JOIN "Project" p ON p."id" = a."projectId" AND ${notDeleted("p")}` : sql``}
  ${productCategories ? sql`LEFT JOIN "ProductCategory" pc ON pc.id = a."productCategoryId" AND ${notDeleted("pc")}` : sql``}
  ${categories ? sql`LEFT JOIN ${spendingCategoryCatalogSql(draft)} c ON c."id" = a."spendingCategoryId" AND ${notDeleted("c")}` : sql``}
  ${expenseIds ? sql`WHERE a."expenseId" IN (SELECT "id" FROM selected_expense)` : sql``}
`;
};

/**
 * Ids a caller already holds, or the requested public codes: each statement
 * resolves those to live records, and their descendants, itself. An unknown or
 * soft-deleted code matches nothing.
 */
export type ExpenseScopeSet<Id extends string> =
  | readonly Id[]
  | Readonly<{ codes: readonly string[]; includeDescendants: boolean }>;

export type ExpenseAllocationProjectScope = {
  projectIds?: ExpenseScopeSet<ProjectId>;
  presence?: "has" | "none";
  spendingCategoryIds?: ExpenseScopeSet<SpendingCategoryId>;
  categoryPresence?: "has" | "none";
  productCategoryIds?: ExpenseScopeSet<ProductCategoryId>;
  productCategoryPresence?: "has" | "none";
  productCategoryRemainders?: readonly ExpenseProductCategoryRemainder[];
  trades?: readonly Trade[];
  tradePresence?: "has" | "none";
  costTypes?: readonly CostType[];
  costTypePresence?: "has" | "none";
};

export const expenseAllocationScopeConditionSql = (
  alias: string,
  scope: ExpenseAllocationProjectScope,
): SQL | undefined => {
  const allocation = sql.raw(alias);
  const columnOf = (column: string) =>
    sql`${allocation}.${sql.raw(`"${column}"`)}`;
  const idMatch = (
    column: string,
    entity: "project" | "spendingCategory" | "productCategory",
    set: ExpenseScopeSet<string> | undefined,
  ) => {
    if (set === undefined) return undefined;
    if ("codes" in set)
      return sql`${columnOf(column)} IN ${requestedIdsSql(entity, set.codes, set.includeDescendants)}`;
    return set.length === 0
      ? sql`false`
      : sql`${columnOf(column)} = ANY(${uuidArrayParam(set)})`;
  };
  const shareMatch = (column: string, values?: readonly string[]) =>
    values === undefined
      ? undefined
      : values.length === 0
        ? sql`false`
        : sql`${columnOf(column)} = ANY(${columnArrayParam(values)})`;
  // Picked values OR with the column's presence, as the list's filters do.
  const orPresence = (
    column: string,
    match: SQL | undefined,
    presence: "has" | "none" | undefined,
  ) => {
    const present =
      presence === undefined
        ? undefined
        : sql`${columnOf(column)} IS ${sql.raw(presence === "has" ? "NOT NULL" : "NULL")}`;
    return match && present
      ? sql`(${match} OR ${present})`
      : (match ?? present);
  };
  const conditions = [
    orPresence(
      "projectId",
      idMatch("projectId", "project", scope.projectIds),
      scope.presence,
    ),
    orPresence(
      "spendingCategoryId",
      idMatch(
        "spendingCategoryId",
        "spendingCategory",
        scope.spendingCategoryIds,
      ),
      scope.categoryPresence,
    ),
    orPresence(
      "productCategoryId",
      idMatch("productCategoryId", "productCategory", scope.productCategoryIds),
      scope.productCategoryPresence,
    ),
    shareMatch("productCategoryRemainder", scope.productCategoryRemainders),
    orPresence("trade", shareMatch("trade", scope.trades), scope.tradePresence),
    orPresence(
      "costType",
      shareMatch("costType", scope.costTypes),
      scope.costTypePresence,
    ),
  ].filter((condition) => condition !== undefined);
  return conditions.length === 0
    ? undefined
    : sql`(${sql.join(conditions, sql` AND `)})`;
};

export type ExpenseJointAllocationRawRow =
  RawAllocationRow<ExpenseJointAllocationRow>;

/** Rows of `expenseJointAllocationSql`, as selected or as `to_jsonb` of one. */
export const parseExpenseJointAllocationRows = (
  rows: readonly ExpenseJointAllocationRawRow[],
): ExpenseJointAllocationRow[] => rows.map(decodeAllocationCents);
