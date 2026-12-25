import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { ExpenseId } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { sql, type SQL, type SQLWrapper, type Subquery } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";

import type { ExpenseSpendingCategoryResolutionDraft } from "~/domains/expense/server/repo/expense-category-resolution";
import type { Database, DrizzleTransaction } from "~/server/db";
import { chainValueSql } from "~/server/db/computed/declared-chain";
import { effectiveFieldMatchingRowsSql } from "~/server/db/computed/effective-field";
import { expenseAggregateFields } from "~/server/db/computed/expense-aggregate-sql";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { expense } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { requestedIdsSql } from "~/server/generic/list/repo/declared-filters";

import { principalExpenseInheritanceSql } from "./expense-inheritance";
import {
  expenseAllocationScopeConditionSql,
  eligiblePrincipalWeightSql,
  expenseSelectionConditionSql,
  expenseSelectionIdsSql,
  parseExpenseJointAllocationRows,
  refundAdjustmentUsesNegativePrincipalsSql,
  type ExpenseIdSelection,
  type ExpenseIdRelation,
  type ExpenseAllocationProjectScope,
  type ExpenseJointAllocationRawRow,
  type ExpenseJointAllocationRow,
  type ExpenseProjectAllocationRow,
  type ExpenseScopeSet,
} from "./expense-project-allocation";
import { expenseSharesStoredOrLiveSql } from "./expense-share-store";

/** Each read declares its allocation dimensions before execution. Scope is
 * applied to rounded output shares, never to the complete sibling denominator.
 * Only `shares` exposes which principal line each share follows. */
const derivedReads = {
  shares: { categories: true, projects: true, principals: true },
  projects: { categories: false, projects: true, principals: false },
  projectShares: { categories: false, projects: true, principals: false },
  categories: { categories: true, projects: true, principals: false },
  costs: { categories: false, projects: true, principals: false },
  membership: { categories: false, projects: false, principals: false },
  names: { categories: false, projects: true, principals: false },
  categoryNames: { categories: true, projects: true, principals: false },
  presence: { categories: false, projects: true, principals: false },
} satisfies Record<
  string,
  { categories: boolean; projects: boolean; principals: boolean }
>;

type DerivedRead = keyof typeof derivedReads;
type DerivedReadOptions = {
  scope?: ExpenseAllocationProjectScope;
  draft?: ExpenseSpendingCategoryResolutionDraft;
  expenseIds?: ExpenseIdSelection;
  source?: SQL;
  forceSource?: boolean;
  /** Say which category shares rest on a saved AI suggestion. */
  suggested?: boolean;
};

function projectDerivedReadSql(
  read: DerivedRead,
  allocations: SQL,
  {
    condition,
    forceSource,
  }: { condition: SQL | undefined; forceSource: boolean },
): SQL {
  switch (read) {
    case "membership":
      return sql`SELECT "expenseId" FROM (${allocations}) member_share`;
    case "shares":
      return allocations;
    case "projects":
      return sql`SELECT a."expenseId", a."purchaseId", a."projectId", a."projectShortcode", a."projectName",
        max(a."sourceCents"::bigint)::text AS "sourceCents",
        sum(a."attributedCents"::bigint)::text AS "attributedCents",
        a.basis, bool_or(a.incomplete) AS incomplete
        FROM (${allocations}) a
        GROUP BY a."expenseId", a."purchaseId", a."projectId", a."projectShortcode", a."projectName", a.basis`;
    case "projectShares":
      return sql`SELECT a."expenseId", a."projectId", a."attributedCents"
        FROM (${allocations}) a`;
    case "categories":
      return sql`SELECT a."expenseId", a."spendingCategoryId", a."spendingCategoryShortcode", a."spendingCategoryName",
        (sum(a."attributedCents"::bigint) / 100.0)::float8 AS amount,
        a.basis, bool_or(a."categoryIncomplete") AS incomplete,
        bool_or(a.suggested) AS suggested,
        array_remove(array_agg(DISTINCT a.trade), NULL) AS trades,
        array_remove(array_agg(DISTINCT a."costType"), NULL) AS "costTypes"
        FROM (${allocations}) a
        GROUP BY a."expenseId", a."spendingCategoryId", a."spendingCategoryShortcode", a."spendingCategoryName", a.basis
        ORDER BY a."expenseId", a."spendingCategoryId" NULLS LAST`;
    case "costs":
      if (!condition && !forceSource)
        return sql`SELECT DISTINCT source."id" AS "expenseId", source."costMinor"::float8 / 100 AS cost,
        source."costMinor" AS "costCents", source."projectId"
        FROM (${allocations}) derived_share JOIN "Expense" source ON source.id = derived_share."expenseId"`;
      return sql`SELECT "expenseId", (sum("attributedCents"::bigint) / 100.0)::float8 AS cost,
        sum("attributedCents"::bigint) AS "costCents", min("projectId"::text)::uuid AS "projectId"
        FROM (${allocations}) derived_share GROUP BY "expenseId"`;
    case "names":
    case "categoryNames":
      return sql`SELECT "expenseId",
        string_agg(DISTINCT "projectName", ', ' ORDER BY "projectName") AS "projectNames",
        string_agg(DISTINCT "spendingCategoryName", ', ' ORDER BY "spendingCategoryName") AS "spendingCategoryNames"
        FROM (${allocations}) derived_share GROUP BY "expenseId"`;
    case "presence":
      return sql`SELECT "expenseId", bool_or("projectId" IS NOT NULL) AS "anyProject",
        bool_or("projectId" IS NULL) AS "noProject"
        FROM (${allocations}) derived_share GROUP BY "expenseId"`;
  }
}

export function expenseDerivedReadSql(
  read: DerivedRead,
  {
    scope,
    expenseIds,
    draft,
    source: preparedSource,
    forceSource = false,
    suggested = false,
  }: DerivedReadOptions = {},
): SQL {
  if (read === "costs" && !scope && !forceSource)
    return sql`SELECT source."id" AS "expenseId", source."costMinor"::float8 / 100 AS cost,
      source."costMinor" AS "costCents", source."projectId"
      FROM "Expense" source WHERE ${notDeleted("source")}
      ${expenseIds ? sql`AND ${expenseSelectionConditionSql(sql`source."id"`, expenseIds)}` : sql``}`;
  const categories =
    derivedReads[read].categories ||
    scope?.spendingCategoryIds !== undefined ||
    scope?.categoryPresence !== undefined;
  const productCategories =
    read === "shares" ||
    scope?.productCategoryIds !== undefined ||
    scope?.productCategoryPresence !== undefined ||
    scope?.productCategoryRemainders !== undefined;
  const trades =
    categories ||
    scope?.trades !== undefined ||
    scope?.tradePresence !== undefined;
  const projects =
    derivedReads[read].projects ||
    scope?.projectIds !== undefined ||
    scope?.presence !== undefined;
  const condition = scope
    ? expenseAllocationScopeConditionSql("allocation", scope)
    : undefined;
  if (
    read === "membership" &&
    !categories &&
    !productCategories &&
    !trades &&
    scope?.costTypes === undefined &&
    scope?.costTypePresence === undefined &&
    draft === undefined &&
    preparedSource === undefined
  ) {
    const membership = expenseProjectMembershipSql({
      expenseIds,
      projectIds: expenseScopeProjectIds(scope),
    });
    return sql`SELECT "expenseId" FROM (${membership}) allocation WHERE ${condition ?? sql`true`}`;
  }
  const source =
    preparedSource ??
    expenseSharesStoredOrLiveSql(
      expenseAllocationSelection(expenseIds, scope),
      draft,
      {
        categories,
        productCategories,
        trades,
        projects,
        principals: derivedReads[read].principals,
        suggested,
      },
    );
  const allocations = sql`SELECT allocation.* FROM (${source}) allocation WHERE ${condition ?? sql`true`}`;
  return projectDerivedReadSql(read, allocations, { condition, forceSource });
}

const foodProductCategoryIdsSql = (): SQL => {
  const foodFeature = sqlEnumConstant(
    productCategoryFeature,
    productCategoryFeature.enum.food,
  );
  const rows = effectiveFieldMatchingRowsSql(
    "productCategory",
    "feature",
    (value) => sql`${value} = ${foodFeature}`,
  );
  if (rows === null) {
    throw new Error("productCategory.feature no longer inherits by hierarchy");
  }
  return rows;
};

/** Project candidates retain whole Purchases before allocation. The final
 * share filter decides membership after every live sibling supplies its weight. */
export function expenseProjectCandidateIdsSql(projectIds: SQL): SQL {
  const kind = expenseLineKindSchema.enum;
  return sql`WITH selected_projects AS MATERIALIZED (${projectIds}),
    household_selected AS MATERIALIZED (
      SELECT EXISTS (
        SELECT 1 FROM "Project" household_project
        JOIN selected_projects selected ON selected.id = household_project.id
        WHERE household_project.shortcode = 'PRJ-HSHD'
          AND ${notDeleted("household_project")}
      ) AS has_household
    ),
    food_product_categories AS MATERIALIZED (
      SELECT DISTINCT id FROM (${foodProductCategoryIdsSql()}) fc
      WHERE (SELECT has_household FROM household_selected)
    ),
    live_projects AS MATERIALIZED (
      SELECT id FROM "Project"
      WHERE ${notDeleted("Project")}
        AND (SELECT has_household FROM household_selected)
    ),
    direct_candidates AS MATERIALIZED (
      SELECT e.id, e."purchaseId" FROM "Expense" e
      WHERE ${notDeleted("e")} AND e."projectId" IN (SELECT id FROM selected_projects)
      UNION
      SELECT e.id, e."purchaseId" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId" = p.id
      WHERE ${notDeleted("p")} AND ${notDeleted("e")}
        AND p."defaultProjectId" IN (SELECT id FROM selected_projects)
    ),
    food_candidates AS MATERIALIZED (
      SELECT e.id, e."purchaseId" FROM "Expense" e
      JOIN "Product" food_product
        ON food_product.id = e."productId" AND ${notDeleted("food_product")}
      JOIN food_product_categories food_cat
        ON food_cat.id = food_product."categoryId"
      LEFT JOIN live_projects explicit_project
        ON explicit_project.id = e."projectId"
      LEFT JOIN "Purchase" eff_purchase
        ON eff_purchase.id = e."purchaseId" AND ${notDeleted("eff_purchase")}
      LEFT JOIN live_projects purchase_project
        ON purchase_project.id = eff_purchase."defaultProjectId"
      WHERE (SELECT has_household FROM household_selected)
        AND ${notDeleted("e")}
        AND e."lineKind" = ${kind.principal}
        AND explicit_project.id IS NULL
        AND purchase_project.id IS NULL
    )
    SELECT id FROM direct_candidates
    UNION
    SELECT sibling.id FROM "Expense" sibling
    WHERE ${notDeleted("sibling")}
      AND sibling."purchaseId" IN (
        SELECT DISTINCT "purchaseId" FROM direct_candidates WHERE "purchaseId" IS NOT NULL
      )
    UNION
    SELECT id FROM food_candidates
    UNION
    SELECT sibling.id FROM "Expense" sibling
    WHERE (SELECT has_household FROM household_selected)
      AND ${notDeleted("sibling")}
      AND sibling."purchaseId" IN (
        SELECT DISTINCT "purchaseId" FROM food_candidates WHERE "purchaseId" IS NOT NULL
      )`;
}

const expenseScopeProjectIds = (
  scope: ExpenseAllocationProjectScope | undefined,
): SQL | undefined => {
  if (scope?.projectIds === undefined || scope.presence !== undefined)
    return undefined;
  const projects = scope.projectIds;
  return "codes" in projects
    ? sql`SELECT id FROM ${requestedIdsSql("project", projects.codes, projects.includeDescendants)} selected_projects`
    : sql`SELECT unnest(${uuidArrayParam(projects)}) AS id`;
};

const expenseAllocationSelection = (
  expenseIds: ExpenseIdSelection | undefined,
  scope: ExpenseAllocationProjectScope | undefined,
): ExpenseIdSelection | undefined => {
  const projectIds = expenseScopeProjectIds(scope);
  if (projectIds === undefined) return expenseIds;
  return {
    select: sql`SELECT candidate.id FROM (${expenseProjectCandidateIdsSql(projectIds)}) candidate
      ${expenseIds ? sql`WHERE ${expenseSelectionConditionSql(sql`candidate.id`, expenseIds)}` : sql``}`,
  };
};

/** Every live Expense's `(expenseId, projectId)` share rows without attributed cents, for
 * readers that need Project membership but no amounts. It must yield the same
 * pairs as `expenseJointAllocationSql`: a principal follows its inherited
 * Project; an adjustment on a live Purchase gets one share per eligible
 * principal weight (positive lines, else refund lines, else all-$0 lines when
 * none is unpriced) or the Purchase's default Project; an adjustment without a
 * live Purchase follows its own Project; an unclassified line has one share
 * with no Project. Shares count regardless of attributed cents, so zero-cent
 * shares remain members. */
export function expenseProjectMembershipSql({
  expenseIds,
  projectIds,
}: {
  expenseIds?: ExpenseIdSelection;
  projectIds?: SQL;
} = {}): SQL {
  const selected = expenseIds !== undefined || projectIds !== undefined;
  const selectedRows = projectIds
    ? sql`SELECT candidate.* FROM (${expenseProjectCandidateIdsSql(projectIds)}) selected
        JOIN "Expense" candidate ON candidate.id = selected.id
        ${expenseIds ? sql`WHERE ${expenseSelectionConditionSql(sql`candidate.id`, expenseIds)}` : sql``}`
    : sql`SELECT candidate.* FROM "Expense" candidate
        WHERE ${notDeleted("candidate")}
          ${expenseIds ? sql`AND ${expenseSelectionConditionSql(sql`candidate.id`, expenseIds)}` : sql``}`;
  const outputRows = selected ? sql`selected_expense` : sql`"Expense"`;
  const principalRows = expenseIds
    ? sql`(SELECT sibling.* FROM "Expense" sibling
        WHERE ${notDeleted("sibling")}
          AND sibling."purchaseId" IN (SELECT "purchaseId" FROM selected_expense)
        UNION ALL
        SELECT standalone.* FROM selected_expense standalone
        WHERE standalone."purchaseId" IS NULL)`
    : outputRows;
  const inherited = principalExpenseInheritanceSql("e", "live_purchase");
  const kind = expenseLineKindSchema.enum;
  const principalProjectId = chainValueSql("expense", "projectId", {
    override: { value: sql`inherited_explicit_project."id"` },
    purchase: { value: sql`inherited_purchase_project."id"` },
    householdFood: {
      value: sql`CASE WHEN food_cat.id IS NOT NULL THEN (SELECT id FROM household_food_project) END`,
    },
  });
  const membership = sql`WITH ${selected ? sql`selected_expense AS MATERIALIZED (${selectedRows}),` : sql``}
    food_product_categories AS MATERIALIZED (
      SELECT DISTINCT id FROM (${foodProductCategoryIdsSql()}) fc
    ),
    household_food_project AS MATERIALIZED (
      SELECT id FROM "Project"
      WHERE shortcode = 'PRJ-HSHD' AND ${notDeleted("Project")}
      LIMIT 1
    ),
    principal AS MATERIALIZED (
    SELECT e."id", e."purchaseId", ${principalProjectId} AS "projectId",
      e."costMinor" AS cost_cents, live_purchase."id" IS NOT NULL AS live_purchase
    FROM ${principalRows} e
    LEFT JOIN "Purchase" live_purchase
      ON live_purchase."id" = e."purchaseId" AND ${notDeleted("live_purchase")}
    ${inherited.joins}
    LEFT JOIN "Product" food_product
      ON food_product."id" = e."productId" AND ${notDeleted("food_product")}
    LEFT JOIN food_product_categories food_cat
      ON food_cat.id = food_product."categoryId"
    WHERE ${notDeleted("e")} AND e."lineKind" = ${kind.principal}
  ), purchase_direction AS (
    SELECT "purchaseId", coalesce(bool_or(cost_cents > 0), false) AS has_positive,
      coalesce(bool_or(cost_cents < 0), false) AS has_negative,
      bool_or(cost_cents IS NULL) AS has_unpriced_principal
    FROM principal WHERE live_purchase GROUP BY "purchaseId"
  ), weight_project AS (
    SELECT DISTINCT f."purchaseId", false AS for_refund, f."projectId"
    FROM principal f JOIN purchase_direction d USING ("purchaseId")
    WHERE ${eligiblePrincipalWeightSql}
    UNION ALL
    SELECT DISTINCT f."purchaseId", true AS for_refund, f."projectId"
    FROM principal f JOIN purchase_direction d USING ("purchaseId")
    WHERE d.has_positive AND d.has_negative AND f.cost_cents < 0
  ), purchase_project AS (
    SELECT "purchaseId", for_refund, "projectId" FROM weight_project
    UNION ALL
    SELECT p."id", false AS for_refund, default_project."id" FROM "Purchase" p
    LEFT JOIN "Project" default_project
      ON default_project."id" = p."defaultProjectId" AND ${notDeleted("default_project")}
    WHERE ${notDeleted("p")}
      ${selected ? sql`AND p.id IN (SELECT "purchaseId" FROM selected_expense)` : sql``}
      AND NOT EXISTS (SELECT 1 FROM weight_project w WHERE w."purchaseId" = p."id" AND NOT w.for_refund)
  )
  SELECT "id" AS "expenseId", "projectId" FROM principal
  ${selected ? sql`WHERE id IN (SELECT id FROM selected_expense)` : sql``}
  UNION ALL
  SELECT e."id", CASE WHEN p."id" IS NULL THEN standalone_project."id" ELSE w."projectId" END
  FROM ${outputRows} e
  LEFT JOIN "Purchase" p ON p."id" = e."purchaseId" AND ${notDeleted("p")}
  LEFT JOIN purchase_direction d ON d."purchaseId" = p."id"
  LEFT JOIN purchase_project w ON w."purchaseId" = p."id"
    AND w.for_refund = (${refundAdjustmentUsesNegativePrincipalsSql("e", "d")})
  LEFT JOIN "Project" standalone_project
    ON standalone_project."id" = e."projectId" AND ${notDeleted("standalone_project")}
  WHERE ${notDeleted("e")} AND e."lineKind" NOT IN (${kind.principal}, ${kind.unclassified})
  UNION ALL
  SELECT e."id", NULL::uuid FROM ${outputRows} e
  WHERE ${notDeleted("e")} AND e."lineKind" = ${kind.unclassified}`;
  return projectIds
    ? sql`SELECT membership.* FROM (${membership}) membership
        WHERE membership."projectId" IN (${projectIds})`
    : membership;
}

/** Plain-root list predicates need any matching share, including zero cents.
 * IN handles repeated shares without grouping their costs or multiplying rows. */
export const expenseDerivedMembershipSql = (
  expenseId: SQL,
  scope: ExpenseAllocationProjectScope,
  expenseIds?: ExpenseIdSelection,
): SQL =>
  sql`${expenseId} IN (${expenseDerivedReadSql("membership", { scope, expenseIds })})`;

type DerivedValues = { cost: number | null } & {
  projectNames: ExpenseJointAllocationRow["projectName"];
  spendingCategoryNames: ExpenseJointAllocationRow["spendingCategoryName"];
};

/** A plain-root sort/projection cannot join. PostgreSQL evaluates this grouped
 * dictionary as one InitPlan, then extracts values without allocating per row. */
export function expenseDerivedValueSql<K extends keyof DerivedValues>(
  field: K,
  expenseId: SQL,
  scope?: ExpenseAllocationProjectScope,
  expenseIds?: ExpenseIdSelection,
): SQL<DerivedValues[K]> {
  const read =
    field === "cost"
      ? "costs"
      : field === "spendingCategoryNames"
        ? "categoryNames"
        : "names";
  const values = sql`(SELECT jsonb_object_agg("expenseId", ${sql.identifier(field)})
    FROM (${expenseDerivedReadSql(read, { scope, expenseIds })}) derived_value)`;
  const value = sql`${values} ->> ${expenseId}::text`;
  if (field === "cost") return sql`(${value})::float8`;
  return sql`${value}`;
}

/** One row per selected expense, suitable for joined grouped queries. */
export const expenseDerivedCostsSql = (
  scope?: ExpenseAllocationProjectScope,
  expenseIds?: ExpenseIdSelection,
): SQL => expenseDerivedReadSql("costs", { scope, expenseIds });

export function expenseDerivedCostRead(
  db: Database | DrizzleTransaction,
  scope?: ExpenseAllocationProjectScope,
  expenseIds?: ExpenseIdSelection,
  preparedCosts?: SQL,
  forceDerivedCosts = false,
) {
  const useDerived = Boolean(scope || forceDerivedCosts);
  const relation =
    preparedCosts ??
    sql`(${expenseDerivedCostsSql(scope, expenseIds)}) derived_cost`;
  const cost = useDerived
    ? sql<number | null>`derived_cost.cost`
    : sql<number | null>`${minorToDollarsSql(expense.cost, "float8")}`;
  const select = <Fields extends SelectedFields>(fields: Fields) => {
    const query = unwrapDb(db).select(fields).from(expense);
    return useDerived
      ? query.innerJoin(relation, sql`derived_cost."expenseId" = ${expense.id}`)
      : query;
  };
  return { cost, select, aggregate: expenseAggregateFields(cost) };
}

/** Relational ledger population shared by analytical callers. */
export const expenseSelectionForWhere = (where?: SQL): ExpenseIdRelation => ({
  select: sql`SELECT ${expense.id} AS id FROM ${expense} WHERE ${where ?? sql`true`}`,
});

export async function loadExpenseProjectAllocations(
  db: Database | DrizzleTransaction,
  expenseIds?: readonly ExpenseId[],
): Promise<ExpenseProjectAllocationRow[]> {
  const result = await unwrapDb(db).execute<
    Omit<ExpenseProjectAllocationRow, "sourceCents" | "attributedCents"> & {
      sourceCents: string | number | null;
      attributedCents: string | number | null;
    }
  >(expenseDerivedReadSql("projects", { expenseIds }));
  return result.rows.map((row) => ({
    ...row,
    sourceCents: row.sourceCents === null ? null : BigInt(row.sourceCents),
    attributedCents:
      row.attributedCents === null ? null : BigInt(row.attributedCents),
  }));
}

export async function loadExpenseJointAllocations(
  db: Database | DrizzleTransaction,
  expenseIds?: readonly ExpenseId[],
  draft?: ExpenseSpendingCategoryResolutionDraft,
): Promise<ExpenseJointAllocationRow[]> {
  const result = await unwrapDb(db).execute<ExpenseJointAllocationRawRow>(
    expenseDerivedReadSql("shares", { expenseIds, draft, suggested: true }),
  );
  return parseExpenseJointAllocationRows(result.rows);
}

export type DerivedProjectionQuery = SQLWrapper & {
  readonly _: { readonly result: object[] };
  as(alias: string): Subquery;
};
type DerivedProjectionResults<
  Queries extends Record<string, DerivedProjectionQuery>,
> = {
  [K in keyof Queries]: Queries[K]["_"]["result"];
};

export type ExpenseDerivedReadContext = {
  scope: ExpenseAllocationProjectScope | undefined;
  where: SQL | undefined;
  expenseIds: readonly ExpenseId[] | ExpenseIdRelation;
};

export type ExpenseDerivedBatchOptions = {
  /**
   * When supplied, apportions each expense's shares across raw beneficiary
   * weights via Proportional Floor + Residual Interval Overlap, drops
   * `guest`-kind beneficiary shares, and re-sums remaining non-guest shares
   * before downstream cost/share projections.
   */
  guestBeneficiaryWeightsSql?: SQL;
  /** Say which category shares rest on a saved AI suggestion. */
  suggested?: boolean;
};

const derivedBatchRead = (
  db: Database,
  context: ExpenseDerivedReadContext,
  group = 0,
  forceDerivedCosts = false,
) => ({
  ...context,
  ...expenseDerivedCostRead(
    db,
    context.scope,
    context.expenseIds,
    sql`${sql.identifier(`expense_derived_cost_${group}`)} derived_cost`,
    forceDerivedCosts,
  ),
  allocations: context.scope
    ? sql`${sql.identifier(`expense_derived_share_${group}`)} allocation`
    : sql`expense_derived_allocation allocation`,
  unscopedAllocations: sql`expense_derived_allocation allocation`,
});

export type ExpenseDerivedBatchRead = ReturnType<typeof derivedBatchRead>;

/** Compatible projections share selected purchases, scope membership, rounded
 * shares and grouped costs in one statement. Positional column aliases retain
 * the declaration's result keys when PostgreSQL words each JSON projection. */
export async function executeExpenseDerivedBatch<
  Queries extends Record<string, DerivedProjectionQuery>,
>(
  db: Database,
  context: ExpenseDerivedReadContext,
  projections: (read: ExpenseDerivedBatchRead) => Queries,
  options?: ExpenseDerivedBatchOptions,
): Promise<DerivedProjectionResults<Queries>> {
  return executeExpenseDerivedBatches(
    db,
    { read: context },
    (reads) => projections(reads.read!),
    options,
  );
}

/** Different facet masks share the principal weighting. Equivalent share masks
 * also share their grouped relations, even when their stored row filters differ. */
export async function executeExpenseDerivedBatches<
  Queries extends Record<string, DerivedProjectionQuery>,
>(
  db: Database,
  contexts: Readonly<Record<string, ExpenseDerivedReadContext>>,
  projections: (
    reads: Readonly<Record<string, ExpenseDerivedBatchRead>>,
  ) => Queries,
  options?: ExpenseDerivedBatchOptions,
): Promise<DerivedProjectionResults<Queries>> {
  const result = await unwrapDb(db).execute<DerivedProjectionResults<Queries>>(
    expenseDerivedBatchesSql(db, contexts, projections, options),
    "objects",
  );
  // SAFETY: the builder names each JSON array with its projection key and
  // positional aliases reproduce the Drizzle query's declared result fields.
  return result[0] as DerivedProjectionResults<Queries>;
}

/** Order-insensitive identity of one scope set, so equal scopes share relations. */
const maskScopeSet = (set: ExpenseScopeSet<string> | undefined) =>
  set === undefined
    ? undefined
    : "codes" in set
      ? {
          codes: [...set.codes].sort(),
          includeDescendants: set.includeDescendants,
        }
      : [...set].sort();

/** The executed statement is also available to EXPLAIN at the real batch boundary. */
export function expenseDerivedBatchesSql<
  Queries extends Record<string, DerivedProjectionQuery>,
>(
  db: Database,
  contexts: Readonly<Record<string, ExpenseDerivedReadContext>>,
  projections: (
    reads: Readonly<Record<string, ExpenseDerivedBatchRead>>,
  ) => Queries,
  options?: ExpenseDerivedBatchOptions,
): SQL {
  const guestWeightsSql = options?.guestBeneficiaryWeightsSql;
  const forceDerivedCosts = Boolean(guestWeightsSql);
  const groups: Array<{ scope: ExpenseAllocationProjectScope | undefined }> =
    [];
  const groupByScope = new Map<string, number>();
  const reads = Object.fromEntries(
    Object.entries(contexts).map(([key, context]) => {
      const scope = context.scope;
      const mask = scope
        ? JSON.stringify({
            projectIds: maskScopeSet(scope.projectIds),
            presence: scope.presence,
            spendingCategoryIds: maskScopeSet(scope.spendingCategoryIds),
            categoryPresence: scope.categoryPresence,
            productCategoryIds: maskScopeSet(scope.productCategoryIds),
            productCategoryPresence: scope.productCategoryPresence,
            productCategoryRemainders: scope.productCategoryRemainders
              ? [...scope.productCategoryRemainders].sort()
              : undefined,
            tradePresence: scope.tradePresence,
            costTypePresence: scope.costTypePresence,
            trades: scope.trades ? [...scope.trades].sort() : undefined,
            costTypes: scope.costTypes
              ? [...scope.costTypes].sort()
              : undefined,
          })
        : "unscoped";
      let group = groupByScope.get(mask);
      if (group === undefined) {
        group = groups.length;
        groups.push({ scope });
        groupByScope.set(mask, group);
      }
      return [key, derivedBatchRead(db, context, group, forceDerivedCosts)];
    }),
  );
  const queries = projections(reads);
  const columns = Object.entries(queries).map(([key, query]) => {
    const rows = query.as("derived_rows");
    const names = Object.keys(rows._.selectedFields).map((name) =>
      sql.identifier(name),
    );
    return sql`(SELECT coalesce(jsonb_agg(to_jsonb(derived_rows)), '[]'::jsonb)
      FROM ${rows}(${sql.join(names, sql`, `)})) AS ${sql.identifier(key)}`;
  });
  const selected = Object.values(contexts).map((context) =>
    expenseSelectionIdsSql(
      expenseAllocationSelection(context.expenseIds, context.scope) ??
        context.expenseIds,
    ),
  );
  const expenseIds = {
    select: sql`SELECT DISTINCT id FROM (${sql.join(selected, sql` UNION ALL `)}) selected_ids`,
  };
  const relations = groups.flatMap(({ scope }, group) => {
    const shareName = sql.identifier(`expense_derived_share_${group}`);
    const costName = sql.identifier(`expense_derived_cost_${group}`);
    const out: SQL[] = [];
    if (scope !== undefined) {
      const shares = expenseDerivedReadSql("shares", {
        scope,
        source: sql`SELECT * FROM expense_derived_allocation`,
      });
      out.push(sql`${shareName} AS MATERIALIZED (${shares})`);
    }
    if (scope !== undefined || forceDerivedCosts) {
      const costs = expenseDerivedReadSql("costs", {
        scope,
        source:
          scope !== undefined
            ? sql`SELECT * FROM ${shareName}`
            : sql`SELECT * FROM expense_derived_allocation`,
        forceSource: forceDerivedCosts,
      });
      out.push(sql`${costName} AS MATERIALIZED (${costs})`);
    }
    return out;
  });
  const guestKind = ledgerPartyKind.enum.guest;
  const allocationCtes = guestWeightsSql
    ? sql`
      _eda_shares AS MATERIALIZED (
        ${expenseSharesStoredOrLiveSql(expenseIds, undefined, { suggested: options?.suggested })}
      ),
      _eda_weights_scoped AS MATERIALIZED (
        SELECT
          w."expenseId",
          w."partyKey",
          w."partyKind",
          w.weight
        FROM (${guestWeightsSql}) w
        WHERE EXISTS (
          SELECT 1 FROM _eda_shares s WHERE s."expenseId" = w."expenseId"
        )
      ),
      _eda_guest_expenses AS MATERIALIZED (
        SELECT DISTINCT w."expenseId"
        FROM _eda_weights_scoped w
        WHERE w."partyKind" = ${guestKind}
      ),
      _eda_raw AS MATERIALIZED (
        SELECT
          row_number() OVER (
            PARTITION BY allocation."expenseId"
            ORDER BY
              coalesce(allocation."principalExpenseId"::text, ''),
              coalesce(allocation."projectId"::text, ''),
              coalesce(allocation."spendingCategoryId"::text, ''),
              coalesce(allocation."productCategoryId"::text, ''),
              coalesce(allocation."productCategoryRemainder", ''),
              coalesce(allocation."costType", ''),
              coalesce(allocation.trade, ''),
              allocation.basis
          ) AS _exp_share_idx,
          allocation.*
        FROM _eda_shares allocation
        WHERE EXISTS (
          SELECT 1 FROM _eda_guest_expenses ge WHERE ge."expenseId" = allocation."expenseId"
        )
      ),
      _eda_exp_totals AS (
        SELECT
          "expenseId",
          sum("attributedCents"::bigint)::bigint AS _exp_total,
          bool_or("attributedCents" IS NULL) AS _exp_unpriced
        FROM _eda_raw
        GROUP BY "expenseId"
      ),
      _eda_party_seed AS (
        SELECT
          et."expenseId",
          et._exp_total,
          et._exp_unpriced,
          coalesce(w."partyKey", '__unattributed_beneficiary__') AS _party_key,
          w."partyKind" AS _party_kind,
          coalesce(w.weight::numeric, 1::numeric) AS _weight,
          sum(coalesce(w.weight::numeric, 1::numeric)) OVER (PARTITION BY et."expenseId") AS _total_weight
        FROM _eda_exp_totals et
        LEFT JOIN _eda_weights_scoped w ON w."expenseId" = et."expenseId"
      ),
      _eda_party_based AS (
        SELECT
          ps.*,
          CASE
            WHEN ps._exp_unpriced OR ps._exp_total = 0 THEN 0::bigint
            ELSE floor(abs(ps._exp_total)::numeric * ps._weight / ps._total_weight)::bigint
          END AS _p_base,
          CASE
            WHEN ps._exp_unpriced OR ps._exp_total = 0 THEN 0::numeric
            ELSE mod(abs(ps._exp_total)::numeric * ps._weight, ps._total_weight)
          END AS _p_rem
        FROM _eda_party_seed ps
      ),
      _eda_party_alloc AS (
        SELECT
          pb."expenseId",
          pb._exp_total,
          pb._exp_unpriced,
          pb._party_key,
          pb._party_kind,
          CASE
            WHEN pb._exp_unpriced THEN NULL::bigint
            WHEN pb._exp_total = 0 THEN 0::bigint
            ELSE (pb._p_base + CASE WHEN pb._p_rank <= abs(pb._exp_total) - pb._p_assigned THEN 1 ELSE 0 END)::bigint
          END AS _abs_party_cents
        FROM (
          SELECT
            b.*,
            sum(b._p_base) OVER (PARTITION BY b."expenseId")::bigint AS _p_assigned,
            row_number() OVER (
              PARTITION BY b."expenseId"
              ORDER BY b._p_rem DESC, b._party_key ASC
            ) AS _p_rank
          FROM _eda_party_based b
        ) pb
      ),
      _eda_cells AS (
        SELECT
          s."expenseId",
          s._exp_share_idx,
          s."attributedCents"::bigint AS _share_cents,
          pa._exp_total,
          pa._exp_unpriced,
          pa._party_key,
          pa._party_kind,
          pa._abs_party_cents,
          CASE
            WHEN pa._exp_unpriced OR s."attributedCents" IS NULL THEN NULL::bigint
            WHEN pa._exp_total = 0 THEN 0::bigint
            ELSE floor(abs(s."attributedCents"::bigint)::numeric * pa._abs_party_cents::numeric / abs(pa._exp_total)::numeric)::bigint
          END AS _cell_base
        FROM _eda_raw s
        JOIN _eda_party_alloc pa ON pa."expenseId" = s."expenseId"
      ),
      _eda_row_def AS (
        SELECT
          "expenseId",
          _exp_share_idx,
          sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _exp_share_idx)::bigint AS _r_end,
          (sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _exp_share_idx) - _row_def)::bigint AS _r_start
        FROM (
          SELECT
            "expenseId",
            _exp_share_idx,
            CASE
              WHEN bool_or(_exp_unpriced) THEN 0::bigint
              ELSE (abs(max(_share_cents))::bigint - sum(_cell_base))::bigint
            END AS _row_def
          FROM _eda_cells
          GROUP BY "expenseId", _exp_share_idx
        ) rd
      ),
      _eda_col_def AS (
        SELECT
          "expenseId",
          _party_key,
          sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY _party_key ASC)::bigint AS _c_end,
          (sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY _party_key ASC) - _col_def)::bigint AS _c_start
        FROM (
          SELECT
            "expenseId",
            _party_key,
            CASE
              WHEN bool_or(_exp_unpriced) THEN 0::bigint
              ELSE (max(_abs_party_cents) - sum(_cell_base))::bigint
            END AS _col_def
          FROM _eda_cells
          GROUP BY "expenseId", _party_key
        ) cd
      ),
      _eda_household_share AS (
        SELECT
          c."expenseId",
          c._exp_share_idx,
          CASE
            WHEN bool_or(c._exp_unpriced OR c._share_cents IS NULL) THEN NULL::text
            ELSE sum(
              CASE
                WHEN c._exp_total = 0 THEN 0::bigint
                ELSE (
                  CASE WHEN c._exp_total < 0 THEN -1 ELSE 1 END
                  * (c._cell_base + greatest(0::bigint, least(rd._r_end, cd._c_end) - greatest(rd._r_start, cd._c_start)))
                )::bigint
              END
            )::bigint::text
          END AS "attributedCents"
        FROM _eda_cells c
        JOIN _eda_row_def rd
          ON rd."expenseId" = c."expenseId" AND rd._exp_share_idx = c._exp_share_idx
        JOIN _eda_col_def cd
          ON cd."expenseId" = c."expenseId" AND cd._party_key = c._party_key
        WHERE c._party_kind IS DISTINCT FROM ${guestKind}
        GROUP BY c."expenseId", c._exp_share_idx
      ),
      expense_derived_allocation AS MATERIALIZED (
        SELECT
          s."expenseId",
          s."purchaseId",
          s."principalExpenseId",
          s."projectId",
          s."projectShortcode",
          s."projectName",
          s."productCategoryId",
          s."productCategoryShortcode",
          s."productCategoryName",
          s."productCategoryRemainder",
          s."spendingCategoryId",
          s."spendingCategoryShortcode",
          s."spendingCategoryName",
          s."sourceCents",
          s."attributedCents",
          s.basis,
          s.incomplete,
          s."categoryIncomplete",
          s.suggested,
          s.trade,
          s."costType"
        FROM _eda_shares s
        WHERE NOT EXISTS (
          SELECT 1 FROM _eda_guest_expenses ge WHERE ge."expenseId" = s."expenseId"
        )
        UNION ALL
        SELECT
          s."expenseId",
          s."purchaseId",
          s."principalExpenseId",
          s."projectId",
          s."projectShortcode",
          s."projectName",
          s."productCategoryId",
          s."productCategoryShortcode",
          s."productCategoryName",
          s."productCategoryRemainder",
          s."spendingCategoryId",
          s."spendingCategoryShortcode",
          s."spendingCategoryName",
          s."sourceCents",
          h."attributedCents",
          s.basis,
          s.incomplete,
          s."categoryIncomplete",
          s.suggested,
          s.trade,
          s."costType"
        FROM _eda_raw s
        JOIN _eda_household_share h
          ON h."expenseId" = s."expenseId" AND h._exp_share_idx = s._exp_share_idx
      )`
    : sql`expense_derived_allocation AS MATERIALIZED (${expenseSharesStoredOrLiveSql(expenseIds, undefined, { suggested: options?.suggested })})`;
  return sql`
    WITH ${allocationCtes}${
      relations.length > 0
        ? sql`,
      ${sql.join(relations, sql`, `)}`
        : sql``
    }
    SELECT ${sql.join(columns, sql`, `)}
  `;
}
