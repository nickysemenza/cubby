import type { CostType } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
/**
 * Expense analytics — server-side chart aggregates for the household
 * Expenses tracker (see packages/schemas/src/project.ts's
 * `expenseAnalyticsOut` doc comment). Replaces the client-side grouping that
 * used to run over `expense.chartData`'s fetch-all.
 *
 * Every breakdown shares the expense scaffold's filter compiler from
 * `./lookup`, the same one the expense list uses, so ledger
 * totals (expense.list) and analytics totals (expense.analytics) can never
 * drift under the same filter set. Each breakdown is a single grouped SQL
 * aggregate — Postgres does the summing — run in parallel; never a
 * fetch-everything-then-group-in-JS pass.
 *
 * The aggregate column set (`actual`/`committed`/`credits`/`net`/`count`) and
 * the month-bucket expression are shared with `project/portfolio-analytics.ts`
 * — see `~/server/db/computed/expense-aggregate-sql` for the definitions and why
 * they live there instead of in either directory. Mirrors
 * project/analytics.ts's `projectRollups` split (`spent := sum(cost)` is the
 * same identity as this file's `net`).
 */
import {
  type ExpenseId,
  type ProjectShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  ExpenseAnalyticsOut,
  ExpenseFilters,
  ExpenseMonthlySummaryOut,
  Trade,
} from "@cubby/schemas/project";
import type { ProjectReportCell } from "@cubby/schemas/project-report";
import { and, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import { alias, type SelectedFields } from "drizzle-orm/pg-core";

import { prepareGuestBeneficiaryExclusionWeightsSql } from "~/domains/household-contribution/server/repo/expense-contribution-store";
import type { Database } from "~/server/db";
import {
  EXPENSE_MONTH_BUCKET as MONTH_BUCKET,
  expenseAggregateFields,
  expenseShareAggregateFields,
  actualExpense,
  plannedExpense,
} from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, project, purchase, vendor } from "~/server/db/schema";

import { executeExpenseDerivedBatch } from "./expense-derived-read";
import { principalExpenseInheritanceSql } from "./expense-inheritance";
import {
  prepareExpenseDerivedRead,
  type PreparedExpenseDerivedRead,
} from "./lookup";

const summaryFields = (cost: SQL<number | null>) => ({
  ...expenseAggregateFields(cost),
  unpricedCount: sql<number>`count(*) filter (where ${cost} is null)::int`,
  actualCount: sql<number>`count(*) filter (where ${actualExpense()})::int`,
  plannedCount: sql<number>`count(*) filter (where ${plannedExpense()})::int`,
});

const chargeJoin = alias(purchase, "chargeJoin");

/** The monthly slice Home renders, without the other seven analytics queries. */
export async function expenseMonthlySummary(
  db: Database,
  filters: ExpenseFilters,
  { daily = false }: { daily?: boolean } = {},
): Promise<ExpenseMonthlySummaryOut> {
  const [read, guestBeneficiaryWeightsSql] = await Promise.all([
    prepareExpenseDerivedRead(db, filters),
    prepareGuestBeneficiaryExclusionWeightsSql(db),
  ]);
  const { where: whereClause } = read;
  const datedWhereClause = and(whereClause, isNotNull(expense.date));
  const foldDailyRows = (
    rows: (ExpenseMonthlySummaryOut[number] & { date: string | null })[],
  ): ExpenseMonthlySummaryOut => {
    const months: ExpenseMonthlySummaryOut = [];
    for (const { month, date, ...totals } of rows) {
      if (date === null) months.push({ month, ...totals, daily: [] });
      else months.at(-1)?.daily?.push({ date, ...totals });
    }
    return months;
  };
  const runSummary = async (
    selectRows: (
      queryRead: typeof read,
    ) => Promise<
      (ExpenseMonthlySummaryOut[number] & { date: string | null })[]
    >,
    selectMonthly: (
      queryRead: typeof read,
    ) => Promise<ExpenseMonthlySummaryOut>,
  ): Promise<ExpenseMonthlySummaryOut> => {
    if (guestBeneficiaryWeightsSql) {
      const { rows } = await executeExpenseDerivedBatch(
        db,
        read,
        (batchRead) => ({
          rows: daily
            ? batchRead
                .select({
                  month: MONTH_BUCKET,
                  date: sql<string | null>`${expense.date}::text`,
                  ...batchRead.aggregate,
                })
                .where(datedWhereClause)
                .groupBy(MONTH_BUCKET, sql`rollup(${expense.date})`)
                .orderBy(MONTH_BUCKET, sql`${expense.date} nulls first`)
            : batchRead
                .select({ month: MONTH_BUCKET, ...batchRead.aggregate })
                .where(datedWhereClause)
                .groupBy(MONTH_BUCKET)
                .orderBy(MONTH_BUCKET),
        }),
        { guestBeneficiaryWeightsSql },
      );
      return daily
        ? foldDailyRows(
            rows as (ExpenseMonthlySummaryOut[number] & {
              date: string | null;
            })[],
          )
        : rows;
    }
    return daily
      ? foldDailyRows(await selectRows(read))
      : await selectMonthly(read);
  };
  // ROLLUP keeps monthly totals in the ledger's exact allocation arithmetic.
  // The subtotal sorts before its days. Null-dated expenses are excluded above.
  return await runSummary(
    (q) =>
      q
        .select({
          month: MONTH_BUCKET,
          date: sql<string | null>`${expense.date}::text`,
          ...q.aggregate,
        })
        .where(datedWhereClause)
        .groupBy(MONTH_BUCKET, sql`rollup(${expense.date})`)
        .orderBy(MONTH_BUCKET, sql`${expense.date} nulls first`),
    (q) =>
      q
        .select({ month: MONTH_BUCKET, ...q.aggregate })
        .where(datedWhereClause)
        .groupBy(MONTH_BUCKET)
        .orderBy(MONTH_BUCKET),
  );
}

/**
 * Net spend per month in cents, with the part whose category nobody confirmed.
 * For a total that claims a category; `suggestedCents` is null when no share of
 * the month rests on a suggestion.
 */
export async function expenseMonthlyCategorySpend(
  db: Database,
  filters: ExpenseFilters,
): Promise<{ month: string; cents: number; suggestedCents: number | null }[]> {
  const [context, guestBeneficiaryWeightsSql] = await Promise.all([
    prepareExpenseDerivedRead(db, filters),
    prepareGuestBeneficiaryExclusionWeightsSql(db),
  ]);
  const cents = sql`sum(allocation."attributedCents"::bigint)`;
  const { rows } = await executeExpenseDerivedBatch(
    db,
    context,
    (read) => ({
      rows: getDb(db)
        .select({
          month: MONTH_BUCKET,
          cents: sql<number>`coalesce(${cents}, 0)::float`,
          suggestedCents: sql<
            number | null
          >`(${cents} filter (where allocation.suggested))::float`,
        })
        .from(expense)
        .innerJoin(
          read.allocations,
          sql`allocation."expenseId" = ${expense.id}`,
        )
        .where(and(context.where, isNotNull(expense.date)))
        .groupBy(MONTH_BUCKET),
    }),
    { guestBeneficiaryWeightsSql, suggested: true },
  );
  return rows;
}

/**
 * Actual / committed / credits / net under a filter set: `expenseAnalytics`'s
 * `summary`, without its other eight queries. The project budget reads this so
 * its figures cannot drift from the analytics view's totals.
 */
export async function expenseSpendSummary(
  db: Database,
  filters: ExpenseFilters,
  prepared?: PreparedExpenseDerivedRead,
): Promise<ExpenseAnalyticsOut["summary"]> {
  const [read, guestBeneficiaryWeightsSql] = await Promise.all([
    prepared
      ? Promise.resolve(prepared)
      : prepareExpenseDerivedRead(db, filters),
    prepareGuestBeneficiaryExclusionWeightsSql(db),
  ]);
  const { where: whereClause } = read;
  if (guestBeneficiaryWeightsSql) {
    const { rows } = await executeExpenseDerivedBatch(
      db,
      read,
      (batchRead) => ({
        rows: batchRead
          .select(summaryFields(batchRead.cost))
          .where(whereClause),
      }),
      { guestBeneficiaryWeightsSql },
    );
    return rows[0]!;
  }
  const [summary] = await read
    .select(summaryFields(read.cost))
    .where(whereClause);
  // A GROUP-BY-less aggregate always returns exactly one row.
  return summary!;
}

export async function expenseAnalytics(
  db: Database,
  filters: ExpenseFilters,
  prepared?: PreparedExpenseDerivedRead,
): Promise<ExpenseAnalyticsOut> {
  const [context, guestBeneficiaryWeightsSql] = await Promise.all([
    prepared
      ? Promise.resolve(prepared)
      : prepareExpenseDerivedRead(db, filters),
    prepareGuestBeneficiaryExclusionWeightsSql(db),
  ]);
  const { where: whereClause } = context;
  // Null-date rows belong in lifetime totals, but have no month bucket.
  const datedWhereClause = and(whereClause, isNotNull(expense.date));
  const {
    summaryRows,
    byCostType,
    byTrade,
    tradeCostMatrix,
    monthly,
    byProjectResult,
    byVendor,
  } = await executeExpenseDerivedBatch(
    db,
    context,
    (read) => {
      const shareTrade = sql<Trade | null>`allocation.trade`;
      const shareCostType = sql<CostType>`allocation."costType"`;
      const shares = <K extends SelectedFields>(keys: K) =>
        getDb(db)
          .select({ ...keys, ...expenseShareAggregateFields() })
          .from(expense)
          .innerJoin(
            read.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(whereClause);
      return {
        summaryRows: read.select(summaryFields(read.cost)).where(whereClause),
        byCostType: shares({ costType: shareCostType }).groupBy(shareCostType),
        byTrade: shares({ trade: shareTrade }).groupBy(shareTrade),
        tradeCostMatrix: shares({
          trade: shareTrade,
          costType: shareCostType,
        }).groupBy(shareTrade, shareCostType),
        monthly: read
          .select({ month: MONTH_BUCKET, ...read.aggregate })
          .where(datedWhereClause)
          .groupBy(MONTH_BUCKET),
        // Only live projects receive named buckets; unassigned shares remain
        // in the summary, preserving the visible attribution gap.
        byProjectResult: shares({
          projectShortcode: project.shortcode,
          projectName: project.name,
        })
          .innerJoin(
            project,
            and(
              sql`${project.id} = allocation."projectId"`,
              notDeleted(project),
            ),
          )
          .groupBy(project.shortcode, project.name),
        // Use a separate Purchase alias because ledger vendor/order predicates
        // already select the unaliased Purchase table in their own scope.
        byVendor: read
          .select({
            vendorShortcode: vendor.shortcode,
            vendorName: vendor.name,
            ...read.aggregate,
          })
          .innerJoin(
            chargeJoin,
            and(eq(expense.purchaseId, chargeJoin.id), notDeleted(chargeJoin)),
          )
          .innerJoin(
            vendor,
            and(eq(chargeJoin.vendorId, vendor.id), notDeleted(vendor)),
          )
          .where(whereClause)
          .groupBy(vendor.shortcode, vendor.name),
      };
    },
    { guestBeneficiaryWeightsSql },
  );

  // A GROUP-BY-less aggregate always returns exactly one row, even over zero
  // matching expenses (every sum/count just comes back 0).
  const summary = summaryRows[0]!;

  // Cumulative net over time — a running sum of `monthly`'s already-computed
  // net (already sorted ascending by its own ORDER BY), not a second SQL
  // window-function query.
  monthly.sort((a, b) => a.month.localeCompare(b.month));
  let running = 0;
  const cumulative = monthly.map((row) => {
    running += row.net;
    return { month: row.month, cumulativeNet: running };
  });

  return {
    summary,
    byCostType,
    byTrade,
    tradeCostMatrix,
    monthly,
    cumulative,
    byProject: byProjectResult.map(({ projectShortcode, ...row }) => ({
      ...row,
      projectId: parseShortcodeFor("project", projectShortcode),
    })),
    byVendor: byVendor.map(({ vendorShortcode, ...row }) => ({
      ...row,
      vendorId: parseShortcodeFor("vendor", vendorShortcode),
    })),
  };
}

/**
 * One row per Expense, trade and cost type under a filter set, each with its
 * attributed net. Every breakdown of the project report folds from these rows,
 * so they reconcile to `expenseAnalytics`'s `summary.net`.
 */
export async function expenseShareLines(
  db: Database,
  filters: ExpenseFilters,
  prepared?: PreparedExpenseDerivedRead,
): Promise<ProjectReportCell[]> {
  const [context, guestBeneficiaryWeightsSql] = await Promise.all([
    prepared
      ? Promise.resolve(prepared)
      : prepareExpenseDerivedRead(db, filters),
    prepareGuestBeneficiaryExclusionWeightsSql(db),
  ]);
  const { rows } = await executeExpenseDerivedBatch(
    db,
    context,
    (read) => {
      const trade = sql<Trade | null>`allocation.trade`;
      const costType = sql<CostType | null>`allocation."costType"`;
      const date = sql<string | null>`${expense.date}::text`;
      return {
        rows: getDb(db)
          .select({
            expenseShortcode: expense.shortcode,
            name: expense.name,
            trade,
            costType,
            date,
            planned: expense.future,
            vendorShortcode: vendor.shortcode,
            vendorName: vendor.name,
            net: expenseShareAggregateFields().net,
          })
          .from(expense)
          .innerJoin(
            read.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .leftJoin(
            chargeJoin,
            and(eq(expense.purchaseId, chargeJoin.id), notDeleted(chargeJoin)),
          )
          .leftJoin(
            vendor,
            and(eq(chargeJoin.vendorId, vendor.id), notDeleted(vendor)),
          )
          .where(context.where)
          .groupBy(
            expense.shortcode,
            expense.name,
            trade,
            costType,
            date,
            expense.future,
            vendor.shortcode,
            vendor.name,
          ),
      };
    },
    { guestBeneficiaryWeightsSql },
  );
  return rows.map(({ expenseShortcode, vendorShortcode, ...row }) => ({
    ...row,
    expenseId: parseShortcodeFor("expense", expenseShortcode),
    vendorId:
      vendorShortcode === null
        ? null
        : parseShortcodeFor("vendor", vendorShortcode),
  }));
}

/** Project trade history from other principal lines only. */
export async function expenseTradeAffinity(
  db: Database,
  excludeExpenseId?: ExpenseId,
): Promise<{ projectId: ProjectShortcode; trade: Trade; count: number }[]> {
  const inherited = principalExpenseInheritanceSql("e", "live_purchase");
  const { rows } = await getDb(db).execute<{
    projectShortcode: string;
    trade: Trade;
    count: number;
  }>(sql`
    WITH principal AS MATERIALIZED (
      SELECT ${inherited.projectId} AS "projectId", ${inherited.trade} AS trade
      FROM "Expense" e
      LEFT JOIN "Purchase" live_purchase
        ON live_purchase."id" = e."purchaseId" AND ${notDeleted("live_purchase")}
      ${inherited.joins}
      WHERE ${notDeleted("e")} AND e."lineKind" = ${expenseLineKindSchema.enum.principal}
        ${excludeExpenseId ? sql`AND e.id <> ${excludeExpenseId}` : sql.empty()}
    )
    SELECT p."shortcode" AS "projectShortcode", principal.trade, count(*)::int AS count
    FROM principal
    JOIN "Project" p ON p."id" = principal."projectId" AND ${notDeleted("p")}
    WHERE principal.trade IS NOT NULL
    GROUP BY p."shortcode", principal.trade
  `);

  return rows.map((row) => ({
    projectId: parseShortcodeFor("project", row.projectShortcode),
    trade: row.trade,
    count: row.count,
  }));
}
