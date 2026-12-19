import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { ExpenseId } from "@cubby/schemas/identifiers";
import { sql, type SQL, type SQLWrapper, type Subquery } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";

import type { ExpenseSpendingCategoryResolutionDraft } from "~/domains/expense/server/repo/expense-category-resolution";
import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseAggregateFields } from "~/server/db/computed/expense-aggregate-sql";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { expense } from "~/server/db/schema";
import { requestedIdsSql } from "~/server/generic/list/repo/declared-filters";

import {
  effectiveExpenseProjectSql,
  principalExpenseInheritanceSql,
} from "./expense-inheritance";
import {
  expenseAllocationScopeConditionSql,
  eligiblePrincipalWeightSql,
  expenseSelectionConditionSql,
  expenseSelectionIdsSql,
  parseExpenseJointAllocationRows,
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
};

export function expenseDerivedReadSql(
  read: DerivedRead,
  { scope, expenseIds, draft, source: preparedSource }: DerivedReadOptions = {},
): SQL {
  if (read === "costs" && !scope)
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
      },
    );
  const allocations = sql`SELECT allocation.* FROM (${source}) allocation WHERE ${condition ?? sql`true`}`;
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
    case "categories":
      return sql`SELECT a."expenseId", a."spendingCategoryId", a."spendingCategoryShortcode", a."spendingCategoryName",
        (sum(a."attributedCents"::bigint) / 100.0)::float8 AS amount,
        a.basis, bool_or(a."categoryIncomplete") AS incomplete,
        array_remove(array_agg(DISTINCT a.trade), NULL) AS trades,
        array_remove(array_agg(DISTINCT a."costType"), NULL) AS "costTypes"
        FROM (${allocations}) a
        GROUP BY a."expenseId", a."spendingCategoryId", a."spendingCategoryShortcode", a."spendingCategoryName", a.basis
        ORDER BY a."expenseId", a."spendingCategoryId" NULLS LAST`;
    case "costs":
      if (!condition)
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

/** Project candidates retain whole Purchases before allocation. The final
 * share filter decides membership after every live sibling supplies its weight. */
export function expenseProjectCandidateIdsSql(projectIds: SQL): SQL {
  const kind = expenseLineKindSchema.enum;
  return sql`WITH selected_projects AS MATERIALIZED (${projectIds}),
    project_candidates AS MATERIALIZED (
    SELECT e.id, e."purchaseId" FROM "Expense" e
    WHERE ${notDeleted("e")} AND e."projectId" IN (SELECT id FROM selected_projects)
    UNION
    SELECT e.id, e."purchaseId" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId" = p.id
    WHERE ${notDeleted("p")} AND ${notDeleted("e")}
      AND p."defaultProjectId" IN (SELECT id FROM selected_projects)
    UNION
    SELECT e.id, e."purchaseId" FROM "Expense" e
    WHERE ${notDeleted("e")} AND e."lineKind" = ${kind.principal}
      AND e."productId" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "Project" household_project
        JOIN selected_projects selected ON selected.id = household_project.id
        WHERE household_project.shortcode = 'PRJ-HSHD'
          AND ${notDeleted("household_project")})
      AND ${effectiveExpenseProjectSql("e")} IN (SELECT id FROM selected_projects)
    ) SELECT id FROM project_candidates
    UNION
    SELECT sibling.id FROM "Expense" sibling
    WHERE ${notDeleted("sibling")}
      AND sibling."purchaseId" IN (SELECT "purchaseId" FROM project_candidates)`;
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
  const membership = sql`WITH ${selected ? sql`selected_expense AS MATERIALIZED (${selectedRows}),` : sql``}
    principal AS MATERIALIZED (
    SELECT e."id", e."purchaseId", ${inherited.projectId} AS "projectId",
      e."costMinor" AS cost_cents, live_purchase."id" IS NOT NULL AS live_purchase
    FROM ${principalRows} e
    LEFT JOIN "Purchase" live_purchase
      ON live_purchase."id" = e."purchaseId" AND ${notDeleted("live_purchase")}
    ${inherited.joins}
    WHERE ${notDeleted("e")} AND e."lineKind" = ${kind.principal}
  ), purchase_direction AS (
    SELECT "purchaseId", coalesce(bool_or(cost_cents > 0), false) AS has_positive,
      coalesce(bool_or(cost_cents < 0), false) AS has_negative,
      bool_or(cost_cents IS NULL) AS has_unpriced_principal
    FROM principal WHERE live_purchase GROUP BY "purchaseId"
  ), weight_project AS (
    SELECT DISTINCT f."purchaseId", f."projectId"
    FROM principal f JOIN purchase_direction d USING ("purchaseId")
    WHERE ${eligiblePrincipalWeightSql}
  ), purchase_project AS (
    SELECT "purchaseId", "projectId" FROM weight_project
    UNION ALL
    SELECT p."id", default_project."id" FROM "Purchase" p
    LEFT JOIN "Project" default_project
      ON default_project."id" = p."defaultProjectId" AND ${notDeleted("default_project")}
    WHERE ${notDeleted("p")}
      ${selected ? sql`AND p.id IN (SELECT "purchaseId" FROM selected_expense)` : sql``}
      AND NOT EXISTS (SELECT 1 FROM weight_project w WHERE w."purchaseId" = p."id")
  )
  SELECT "id" AS "expenseId", "projectId" FROM principal
  ${selected ? sql`WHERE id IN (SELECT id FROM selected_expense)` : sql``}
  UNION ALL
  SELECT e."id", CASE WHEN p."id" IS NULL THEN standalone_project."id" ELSE w."projectId" END
  FROM ${outputRows} e
  LEFT JOIN "Purchase" p ON p."id" = e."purchaseId" AND ${notDeleted("p")}
  LEFT JOIN purchase_project w ON w."purchaseId" = p."id"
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
) {
  const relation =
    preparedCosts ??
    sql`(${expenseDerivedCostsSql(scope, expenseIds)}) derived_cost`;
  const cost = scope
    ? sql<number | null>`derived_cost.cost`
    : sql<number | null>`${minorToDollarsSql(expense.cost, "float8")}`;
  const select = <Fields extends SelectedFields>(fields: Fields) => {
    const query = unwrapDb(db).select(fields).from(expense);
    return scope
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
    expenseDerivedReadSql("shares", { expenseIds, draft }),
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

const derivedBatchRead = (
  db: Database,
  context: ExpenseDerivedReadContext,
  group = 0,
) => ({
  ...context,
  ...expenseDerivedCostRead(
    db,
    context.scope,
    context.expenseIds,
    sql`${sql.identifier(`expense_derived_cost_${group}`)} derived_cost`,
  ),
  allocations: sql`${sql.identifier(`expense_derived_share_${group}`)} allocation`,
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
): Promise<DerivedProjectionResults<Queries>> {
  return executeExpenseDerivedBatches(db, { read: context }, (reads) =>
    projections(reads.read!),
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
): Promise<DerivedProjectionResults<Queries>> {
  const result = await unwrapDb(db).execute<DerivedProjectionResults<Queries>>(
    expenseDerivedBatchesSql(db, contexts, projections),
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
): SQL {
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
      return [key, derivedBatchRead(db, context, group)];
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
    const shares = expenseDerivedReadSql("shares", {
      scope,
      source: sql`SELECT * FROM expense_derived_allocation`,
    });
    const costs = expenseDerivedReadSql("costs", {
      scope,
      source: sql`SELECT * FROM ${shareName}`,
    });
    return [
      sql`${shareName} AS MATERIALIZED (${shares})`,
      sql`${costName} AS MATERIALIZED (${costs})`,
    ];
  });
  return sql`
    WITH expense_derived_allocation AS MATERIALIZED (${expenseSharesStoredOrLiveSql(expenseIds)}),
      ${sql.join(relations, sql`, `)}
    SELECT ${sql.join(columns, sql`, `)}
  `;
}
