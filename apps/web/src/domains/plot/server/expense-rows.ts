import { and, asc, desc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  executeExpenseDerivedBatch,
  type ExpenseDerivedBatchRead,
} from "~/domains/expense/server/repo/expense-derived-read";
import { expenseAllocationScopeConditionSql } from "~/domains/expense/server/repo/expense-project-allocation";
import { prepareExpenseDerivedRead } from "~/domains/expense/server/repo/lookup";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, purchase, vendor } from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  plotExpenseRowsInputSchema,
  type PlotExpenseContributionRow,
  type PlotExpenseRowsInput,
  type PlotExpenseRowsOutput,
} from "../../../../../../packages/schemas/src/plot-expense-rows";
import {
  explainExpenseContributionDrill,
  type ExpensePlotDimension,
} from "./expense-drill";
import { OTHER_BUCKET } from "./fold";
import {
  applyExpenseDimensionJoins,
  buildExpensePlotFilters,
  expenseMetricSignCondition,
  expensePathSegmentConditionSql,
} from "./sources/expense";
import { buildTimeSpine } from "./spine";

const rowPurchaseAlias = alias(purchase, "drillPurchase");
const rowVendorAlias = alias(vendor, "drillVendor");

function resolveDrillDateWindow(input: PlotExpenseRowsInput): {
  dateFrom: string;
  dateTo: string;
  empty: boolean;
} {
  if (!input.bucketKey || !input.granularity) {
    return { dateFrom: input.dateFrom, dateTo: input.dateTo, empty: false };
  }
  const spine = buildTimeSpine(input.dateFrom, input.dateTo, input.granularity);
  const bucket = spine.buckets.find((b) => b.key === input.bucketKey);
  if (!bucket) {
    return { dateFrom: input.dateFrom, dateTo: input.dateTo, empty: true };
  }
  const dateFrom =
    bucket.start > input.dateFrom ? bucket.start : input.dateFrom;
  const dateTo = bucket.end < input.dateTo ? bucket.end : input.dateTo;
  return { dateFrom, dateTo, empty: dateFrom > dateTo };
}

function buildFilteredSharesSubquery(params: {
  db: Database;
  prepared: ExpenseDerivedBatchRead;
  input: PlotExpenseRowsInput;
  where: SQL | undefined;
  categoryParent?: string;
}) {
  const { db, prepared, input, where, categoryParent } = params;
  const path = input.path ?? [];
  const pathDimensions: ExpensePlotDimension[] = path.map((s) => s.dimension);
  const signCond = expenseMetricSignCondition(input.metric);
  const pathConds = path.map((segment) =>
    expensePathSegmentConditionSql(segment, { categoryParent }),
  );

  const base = getDb(db)
    .select({
      expenseId: expense.id,
      expenseShortcode: expense.shortcode,
      expenseName: expense.name,
      date: sql<string | null>`to_char(${expense.date}, 'YYYY-MM-DD')`,
      future: expense.future,
      lineKind: expense.lineKind,
      receiptCents: sql<number | null>`${expense.cost}::bigint`,
      attributedCents: sql<number>`allocation."attributedCents"::bigint`,
      basis: sql<string | null>`allocation.basis`,
      incomplete: sql<boolean>`coalesce(allocation.incomplete, false) OR coalesce(allocation."categoryIncomplete", false)`,
      purchaseId: rowPurchaseAlias.id,
      purchaseShortcode: rowPurchaseAlias.shortcode,
      purchaseName: rowPurchaseAlias.name,
      vendorShortcode: rowVendorAlias.shortcode,
      vendorName: rowVendorAlias.name,
      spendingCategoryShortcode: sql<
        string | null
      >`allocation."spendingCategoryShortcode"`,
      spendingCategoryName: sql<
        string | null
      >`allocation."spendingCategoryName"`,
      projectShortcode: sql<string | null>`allocation."projectShortcode"`,
      projectName: sql<string | null>`allocation."projectName"`,
      costType: sql<string | null>`allocation."costType"`,
      trade: sql<string | null>`allocation.trade`,
    })
    .from(expense)
    .innerJoin(
      prepared.allocations,
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .leftJoin(
      rowPurchaseAlias,
      and(
        eq(expense.purchaseId, rowPurchaseAlias.id),
        notDeleted(rowPurchaseAlias),
      ),
    )
    .leftJoin(
      rowVendorAlias,
      and(
        eq(rowPurchaseAlias.vendorId, rowVendorAlias.id),
        notDeleted(rowVendorAlias),
      ),
    )
    .$dynamic();

  return applyExpenseDimensionJoins(base, pathDimensions, { categoryParent })
    .where(and(where, isNotNull(expense.date), signCond, ...pathConds))
    .as("drill_shares");
}

function buildContributionsSubquery(
  db: Database,
  shares: ReturnType<typeof buildFilteredSharesSubquery>,
) {
  return getDb(db)
    .select({
      expenseId: sql<string>`drill_shares."expenseId"::text`,
      expenseShortcode: sql<string>`drill_shares."expenseShortcode"`,
      expenseName: sql<string>`drill_shares."expenseName"`,
      date: sql<string | null>`drill_shares."date"`,
      future: sql<boolean>`drill_shares."future"`,
      lineKind: sql<string>`drill_shares."lineKind"`,
      basis: sql<string | null>`drill_shares."basis"`,
      incomplete: sql<boolean>`bool_or(drill_shares."incomplete")`,
      allocatedCents: sql<number>`coalesce(sum(drill_shares."attributedCents"), 0)::bigint`,
      receiptCents: sql<number | null>`drill_shares."receiptCents"`,
      contributionCount: sql<number>`count(*)::int`,
      purchaseId: sql<string | null>`drill_shares."purchaseId"::text`,
      purchaseShortcode: sql<string | null>`drill_shares."purchaseShortcode"`,
      purchaseName: sql<string | null>`drill_shares."purchaseName"`,
      vendorShortcode: sql<string | null>`drill_shares."vendorShortcode"`,
      vendorName: sql<string | null>`drill_shares."vendorName"`,
      spendingCategoryShortcode: sql<
        string | null
      >`drill_shares."spendingCategoryShortcode"`,
      spendingCategoryName: sql<
        string | null
      >`drill_shares."spendingCategoryName"`,
      projectShortcode: sql<string | null>`drill_shares."projectShortcode"`,
      projectName: sql<string | null>`drill_shares."projectName"`,
      costType: sql<string | null>`drill_shares."costType"`,
      trade: sql<string | null>`drill_shares."trade"`,
    })
    .from(shares)
    .groupBy(
      sql`drill_shares."expenseId"`,
      sql`drill_shares."expenseShortcode"`,
      sql`drill_shares."expenseName"`,
      sql`drill_shares."date"`,
      sql`drill_shares."future"`,
      sql`drill_shares."lineKind"`,
      sql`drill_shares."receiptCents"`,
      sql`drill_shares."basis"`,
      sql`drill_shares."purchaseId"`,
      sql`drill_shares."purchaseShortcode"`,
      sql`drill_shares."purchaseName"`,
      sql`drill_shares."vendorShortcode"`,
      sql`drill_shares."vendorName"`,
      sql`drill_shares."spendingCategoryShortcode"`,
      sql`drill_shares."spendingCategoryName"`,
      sql`drill_shares."projectShortcode"`,
      sql`drill_shares."projectName"`,
      sql`drill_shares."costType"`,
      sql`drill_shares."trade"`,
    )
    .as("grouped_contributions");
}

function buildExpensesSubquery(
  db: Database,
  shares: ReturnType<typeof buildFilteredSharesSubquery>,
) {
  return getDb(db)
    .select({
      expenseId: sql<string>`drill_shares."expenseId"::text`,
      expenseShortcode: sql<string>`drill_shares."expenseShortcode"`,
      expenseName: sql<string>`drill_shares."expenseName"`,
      date: sql<string | null>`drill_shares."date"`,
      future: sql<boolean>`drill_shares."future"`,
      lineKind: sql<string>`drill_shares."lineKind"`,
      basis: sql<
        string | null
      >`CASE WHEN count(distinct drill_shares."basis") = 1 THEN min(drill_shares."basis") ELSE NULL END`,
      incomplete: sql<boolean>`bool_or(drill_shares."incomplete")`,
      allocatedCents: sql<number>`coalesce(sum(drill_shares."attributedCents"), 0)::bigint`,
      receiptCents: sql<number | null>`drill_shares."receiptCents"`,
      contributionCount: sql<number>`count(*)::int`,
      purchaseId: sql<string | null>`drill_shares."purchaseId"::text`,
      purchaseShortcode: sql<string | null>`drill_shares."purchaseShortcode"`,
      purchaseName: sql<string | null>`drill_shares."purchaseName"`,
      vendorShortcode: sql<string | null>`drill_shares."vendorShortcode"`,
      vendorName: sql<string | null>`drill_shares."vendorName"`,
      spendingCategoryShortcode: sql<
        string | null
      >`CASE WHEN count(distinct drill_shares."spendingCategoryShortcode") = 1 THEN min(drill_shares."spendingCategoryShortcode") ELSE NULL END`,
      spendingCategoryName: sql<
        string | null
      >`string_agg(distinct drill_shares."spendingCategoryName", ', ' ORDER BY drill_shares."spendingCategoryName")`,
      projectShortcode: sql<
        string | null
      >`CASE WHEN count(distinct drill_shares."projectShortcode") = 1 THEN min(drill_shares."projectShortcode") ELSE NULL END`,
      projectName: sql<
        string | null
      >`string_agg(distinct drill_shares."projectName", ', ' ORDER BY drill_shares."projectName")`,
      costType: sql<
        string | null
      >`CASE WHEN count(distinct drill_shares."costType") = 1 THEN min(drill_shares."costType") ELSE NULL END`,
      trade: sql<
        string | null
      >`CASE WHEN count(distinct drill_shares."trade") = 1 THEN min(drill_shares."trade") ELSE NULL END`,
    })
    .from(shares)
    .groupBy(
      sql`drill_shares."expenseId"`,
      sql`drill_shares."expenseShortcode"`,
      sql`drill_shares."expenseName"`,
      sql`drill_shares."date"`,
      sql`drill_shares."future"`,
      sql`drill_shares."lineKind"`,
      sql`drill_shares."receiptCents"`,
      sql`drill_shares."purchaseId"`,
      sql`drill_shares."purchaseShortcode"`,
      sql`drill_shares."purchaseName"`,
      sql`drill_shares."vendorShortcode"`,
      sql`drill_shares."vendorName"`,
    )
    .as("grouped_expenses");
}

function buildOrderBy(
  tableAlias: string,
  sortBy: PlotExpenseRowsInput["sortBy"],
  direction: PlotExpenseRowsInput["sortDirection"],
): SQL[] {
  const dir = direction === "asc" ? asc : desc;
  const col = (name: string) =>
    sql`${sql.raw(tableAlias)}.${sql.raw(`"${name}"`)}`;
  const primary =
    sortBy === "allocatedCents"
      ? dir(col("allocatedCents"))
      : sortBy === "receiptCents"
        ? sql`${col("receiptCents")} ${sql.raw(direction === "asc" ? "ASC" : "DESC")} NULLS LAST`
        : sortBy === "name"
          ? dir(col("expenseName"))
          : sql`${col("date")} ${sql.raw(direction === "asc" ? "ASC" : "DESC")} NULLS LAST`;

  return [
    primary,
    sql`${col("date")} DESC NULLS LAST`,
    asc(col("expenseId")),
    asc(col("spendingCategoryShortcode")),
    asc(col("projectShortcode")),
    asc(col("basis")),
  ];
}

/**
 * Precise paginated expense contribution drill query.
 *
 * Evaluates the exact same allocation relation, dimension SQL, `Other`
 * complement predicate, and allocation-grain gross/credit sign filter as
 * `runExpensePlotSource`, returning both allocated cents and full parent
 * receipt cents alongside exact distinct expense and contributing row counts.
 */
export async function executePlotExpenseRows(
  context: AuthenticatedOperationContext,
  rawInput: PlotExpenseRowsInput,
): Promise<PlotExpenseRowsOutput> {
  const input = plotExpenseRowsInputSchema.parse(rawInput);
  const window = resolveDrillDateWindow(input);

  const otherSegment = input.path?.find((s) => s.key === OTHER_BUCKET);
  const hasOtherSegment = Boolean(otherSegment);
  const excludedKeyCount = otherSegment?.excludedKeys?.length ?? 0;

  if (window.empty) {
    return {
      mode: input.mode,
      metric: input.metric,
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
      page: input.page,
      pageSize: input.pageSize,
      totalRows: 0,
      distinctExpenseCount: 0,
      contributingRowCount: 0,
      summary: {
        allocatedNetCents: 0,
        allocatedGrossCents: 0,
        allocatedCreditsCents: 0,
        metricTotalCents: input.metric === "expense.spending_count" ? null : 0,
        receiptTotalCents: 0,
        unpricedExpenseCount: 0,
      },
      explanation: explainExpenseContributionDrill({
        metric: input.metric,
        hasOtherSegment,
        excludedKeyCount,
        distinctExpenseCount: 0,
        contributingRowCount: 0,
        allocatedNetCents: 0,
        receiptTotalCents: 0,
      }),
      rows: [],
    };
  }

  const db = context.db;
  const categoryParent = input.path?.some(
    (s) => s.dimension === "spendingCategory",
  )
    ? input.filters?.spendingCategoryParent
    : undefined;

  const derivedRead = await prepareExpenseDerivedRead(
    db,
    buildExpensePlotFilters(input.filters, window.dateFrom, window.dateTo),
  );
  const scopeCond = derivedRead.scope
    ? expenseAllocationScopeConditionSql("allocation", derivedRead.scope)
    : undefined;

  const offset = (input.page - 1) * input.pageSize;

  const { shareSummary, expenseSummary, contributionCount, pageRows } =
    await executeExpenseDerivedBatch(db, derivedRead, (prepared) => {
      const shares = buildFilteredSharesSubquery({
        db,
        prepared,
        input,
        where: and(derivedRead.where, scopeCond),
        categoryParent,
      });
      const contributions = buildContributionsSubquery(db, shares);
      const expenses = buildExpensesSubquery(db, shares);

      const activeTable =
        input.mode === "contributions" ? contributions : expenses;
      const activeAlias =
        input.mode === "contributions"
          ? "grouped_contributions"
          : "grouped_expenses";
      const orderBy = buildOrderBy(
        activeAlias,
        input.sortBy,
        input.sortDirection,
      );

      return {
        shareSummary: getDb(db)
          .select({
            allocatedNetCents:
              sql<number>`coalesce(sum(drill_shares."attributedCents"), 0)::bigint`.mapWith(
                Number,
              ),
            allocatedGrossCents:
              sql<number>`coalesce(sum(drill_shares."attributedCents") filter (where drill_shares."attributedCents" > 0 and (drill_shares."future" = false or drill_shares."future" = true)), 0)::bigint`.mapWith(
                Number,
              ),
            allocatedCreditsCents:
              sql<number>`coalesce(-sum(drill_shares."attributedCents") filter (where drill_shares."attributedCents" < 0), 0)::bigint`.mapWith(
                Number,
              ),
          })
          .from(shares),
        expenseSummary: getDb(db)
          .select({
            distinctExpenseCount: sql<number>`count(*)::int`.mapWith(Number),
            receiptTotalCents:
              sql<number>`coalesce(sum(grouped_expenses."receiptCents"), 0)::bigint`.mapWith(
                Number,
              ),
            unpricedExpenseCount:
              sql<number>`count(*) filter (where grouped_expenses."receiptCents" IS NULL)::int`.mapWith(
                Number,
              ),
          })
          .from(expenses),
        contributionCount: getDb(db)
          .select({
            count: sql<number>`count(*)::int`.mapWith(Number),
          })
          .from(contributions),
        pageRows: getDb(db)
          .select({
            expenseId: sql<string>`${sql.raw(activeAlias)}."expenseId"`,
            expenseShortcode: sql<string>`${sql.raw(activeAlias)}."expenseShortcode"`,
            expenseName: sql<string>`${sql.raw(activeAlias)}."expenseName"`,
            date: sql<string | null>`${sql.raw(activeAlias)}."date"`,
            future: sql<boolean>`${sql.raw(activeAlias)}."future"`,
            lineKind: sql<string>`${sql.raw(activeAlias)}."lineKind"`,
            basis: sql<string | null>`${sql.raw(activeAlias)}."basis"`,
            incomplete: sql<boolean>`${sql.raw(activeAlias)}."incomplete"`,
            allocatedCents:
              sql<number>`${sql.raw(activeAlias)}."allocatedCents"`.mapWith(
                Number,
              ),
            receiptCents: sql<
              number | null
            >`${sql.raw(activeAlias)}."receiptCents"`.mapWith((v) =>
              v === null ? null : Number(v),
            ),
            contributionCount:
              sql<number>`${sql.raw(activeAlias)}."contributionCount"`.mapWith(
                Number,
              ),
            purchaseId: sql<
              string | null
            >`${sql.raw(activeAlias)}."purchaseId"`,
            purchaseShortcode: sql<
              string | null
            >`${sql.raw(activeAlias)}."purchaseShortcode"`,
            purchaseName: sql<
              string | null
            >`${sql.raw(activeAlias)}."purchaseName"`,
            vendorShortcode: sql<
              string | null
            >`${sql.raw(activeAlias)}."vendorShortcode"`,
            vendorName: sql<
              string | null
            >`${sql.raw(activeAlias)}."vendorName"`,
            spendingCategoryShortcode: sql<
              string | null
            >`${sql.raw(activeAlias)}."spendingCategoryShortcode"`,
            spendingCategoryName: sql<
              string | null
            >`${sql.raw(activeAlias)}."spendingCategoryName"`,
            projectShortcode: sql<
              string | null
            >`${sql.raw(activeAlias)}."projectShortcode"`,
            projectName: sql<
              string | null
            >`${sql.raw(activeAlias)}."projectName"`,
            costType: sql<string | null>`${sql.raw(activeAlias)}."costType"`,
            trade: sql<string | null>`${sql.raw(activeAlias)}."trade"`,
          })
          .from(activeTable)
          .orderBy(...orderBy)
          .limit(input.pageSize)
          .offset(offset),
      };
    });

  const sRow = shareSummary[0];
  const eRow = expenseSummary[0];
  const cRow = contributionCount[0];

  const allocatedNetCents = Number(sRow?.allocatedNetCents ?? 0);
  const allocatedGrossCents = Number(sRow?.allocatedGrossCents ?? 0);
  const allocatedCreditsCents = Number(sRow?.allocatedCreditsCents ?? 0);
  const distinctExpenseCount = Number(eRow?.distinctExpenseCount ?? 0);
  const receiptTotalCents = Number(eRow?.receiptTotalCents ?? 0);
  const unpricedExpenseCount = Number(eRow?.unpricedExpenseCount ?? 0);
  const contributingRowCount = Number(cRow?.count ?? 0);

  const metricTotalCents =
    input.metric === "expense.spending_count"
      ? null
      : input.metric === "expense.spending_gross"
        ? allocatedGrossCents
        : input.metric === "expense.spending_credits"
          ? allocatedCreditsCents
          : allocatedNetCents;

  const rows: PlotExpenseContributionRow[] = pageRows.map((row) => ({
    expenseId: row.expenseId,
    expenseShortcode: row.expenseShortcode,
    expenseName: row.expenseName,
    date: row.date,
    future: Boolean(row.future),
    lineKind: row.lineKind,
    basis: row.basis,
    incomplete: Boolean(row.incomplete),
    allocatedCents: Number(row.allocatedCents),
    receiptCents: row.receiptCents === null ? null : Number(row.receiptCents),
    contributionCount: Number(row.contributionCount),
    purchaseId: row.purchaseId,
    purchaseShortcode: row.purchaseShortcode,
    purchaseName: row.purchaseName,
    vendorShortcode: row.vendorShortcode,
    vendorName: row.vendorName,
    spendingCategoryShortcode: row.spendingCategoryShortcode,
    spendingCategoryName: row.spendingCategoryName,
    projectShortcode: row.projectShortcode,
    projectName: row.projectName,
    costType: row.costType,
    trade: row.trade,
  }));

  return {
    mode: input.mode,
    metric: input.metric,
    dateFrom: window.dateFrom,
    dateTo: window.dateTo,
    page: input.page,
    pageSize: input.pageSize,
    totalRows:
      input.mode === "contributions"
        ? contributingRowCount
        : distinctExpenseCount,
    distinctExpenseCount,
    contributingRowCount,
    summary: {
      allocatedNetCents,
      allocatedGrossCents,
      allocatedCreditsCents,
      metricTotalCents,
      receiptTotalCents,
      unpricedExpenseCount,
    },
    explanation: explainExpenseContributionDrill({
      metric: input.metric,
      hasOtherSegment,
      excludedKeyCount,
      distinctExpenseCount,
      contributingRowCount,
      allocatedNetCents,
      receiptTotalCents,
    }),
    rows,
  };
}
