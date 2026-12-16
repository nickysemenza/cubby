import { COST_TYPE_LABELS, type CostType } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { PlotSeriesOut } from "@cubby/schemas/plot";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  executeExpenseDerivedBatch,
  expenseSelectionForWhere,
} from "~/domains/expense/server/repo/expense-derived-read";
import {
  expenseAllocationScopeConditionSql,
  type ExpenseAllocationProjectScope,
} from "~/domains/expense/server/repo/expense-project-allocation";
import {
  analyticsFilters,
  expenseAllocationScope,
  expenseScaffold,
} from "~/domains/expense/server/repo/lookup";
import {
  rootSpendingCategoryBucketFilter,
  rootSpendingCategoryJoins,
  rootSpendingCategoryKeySql,
  rootSpendingCategoryLabelSql,
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";
import type { Database } from "~/server/db";
import {
  actualExpense,
  plannedExpense,
} from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  project,
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import { recordEmojiByCode } from "~/server/entity-kernel/repo/entity-emoji";

import {
  DIRECT_PARENT_BUCKET,
  reconcileTopNCategories,
  UNATTRIBUTED_VENDOR_BUCKET,
  type CategoryBucketInput,
} from "../money-reconcile";
import { bucketKeyForDate, pairCompareValues, type TimeSpine } from "../spine";
import {
  paletteTokenAt,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type ExpenseMetricId =
  | "spending_net"
  | "spending_gross"
  | "spending_credits"
  | "spending_cumulative"
  | "spending_count";

interface ShareRow {
  bucketDay: string;
  groupKey: string | null;
  groupLabel: string | null;
  grossCents: number;
  creditsCents: number;
  netCents: number;
  count: number;
  unpricedCount: number;
}

interface ParentDrillShareRow {
  bucketDay: string;
  spendingCategoryId: string | null;
  basis: string;
  grossCents: number;
  creditsCents: number;
  netCents: number;
  count: number;
  unpricedCount: number;
}

interface PeriodTotals {
  grossCents: number;
  creditsCents: number;
  netCents: number;
  count: number;
  unpricedCount: number;
}

function buildExpenseFilters(
  ctx: PlotSourceContext,
  dateFrom: string,
  dateTo: string,
): ExpenseFilters {
  const f = ctx.request.filters;
  const filters: ExpenseFilters = {
    dateFrom,
    dateTo,
    future: f?.includeFuture ? undefined : false,
  };
  if (f?.spendingCategoryParent) {
    filters.spendingCategoryId = f.spendingCategoryParent;
    filters.includeSubSpendingCategories = true;
  } else if (f?.spendingCategory) {
    filters.spendingCategoryId = f.spendingCategory;
    filters.includeSubSpendingCategories = true;
  }
  if (f?.vendor) filters.vendorId = f.vendor;
  if (f?.project) {
    filters.projectId = f.project;
    filters.includeSubProjects = true;
  }
  if (f?.costType) {
    filters.costType = f.costType as ExpenseFilters["costType"];
  }
  if (f?.lineKind) {
    filters.lineKind = f.lineKind as ExpenseFilters["lineKind"];
  }
  return filters;
}

const centsAggFields = () => ({
  grossCents:
    sql<number>`coalesce(sum(allocation."attributedCents"::bigint) filter (where allocation."attributedCents"::bigint > 0 and (${actualExpense()} or ${plannedExpense()})), 0)::bigint`.mapWith(
      Number,
    ),
  creditsCents:
    sql<number>`coalesce(-sum(allocation."attributedCents"::bigint) filter (where allocation."attributedCents"::bigint < 0), 0)::bigint`.mapWith(
      Number,
    ),
  netCents:
    sql<number>`coalesce(sum(allocation."attributedCents"::bigint), 0)::bigint`.mapWith(
      Number,
    ),
  count: sql<number>`count(distinct ${expense.id})::int`.mapWith(Number),
  unpricedCount:
    sql<number>`count(distinct ${expense.id}) filter (where ${expense.cost} IS NULL)::int`.mapWith(
      Number,
    ),
});

function metricValueFromRow(
  metric: ExpenseMetricId,
  row: {
    grossCents: number;
    creditsCents: number;
    netCents: number;
    count: number;
  },
): number {
  switch (metric) {
    case "spending_gross":
      return row.grossCents;
    case "spending_credits":
      return row.creditsCents;
    case "spending_count":
      return row.count;
    case "spending_net":
    case "spending_cumulative":
      return row.netCents;
  }
}

function buildDrillFilter(
  groupBy: string,
  key: string,
): Record<string, string> | null {
  if (groupBy === "spendingCategory") {
    return rootSpendingCategoryBucketFilter(key) as Record<string, string>;
  }
  if (groupBy === "vendor") return { vendor: key };
  if (groupBy === "project")
    return { project: key, includeSubProjects: "true" };
  if (groupBy === "costType") return { costType: key };
  if (groupBy === "trade") return { trade: key };
  return null;
}

async function queryParentDrillExpenseData(params: {
  db: Database;
  ctx: PlotSourceContext;
  metric: ExpenseMetricId;
  parentDrillCode: string;
  where: SQL | undefined;
  allocationScope: ExpenseAllocationProjectScope | undefined;
  scopeCond: SQL | undefined;
  bucketExpr: SQL<string>;
  spine: TimeSpine;
  indexForBucketDay: (bucketDay: string) => number | undefined;
}): Promise<{
  bucketTotals: number[];
  bucketGross: number[];
  bucketCredits: number[];
  bucketCounts: number[];
  bucketUnpriced: number[];
  overall: PeriodTotals;
  categories: CategoryBucketInput[];
}> {
  const {
    db,
    metric,
    parentDrillCode,
    where,
    allocationScope,
    scopeCond,
    bucketExpr,
    spine,
    indexForBucketDay,
  } = params;
  const bucketCount = spine.buckets.length;
  const bucketTotals = Array<number>(bucketCount).fill(0);
  const bucketGross = Array<number>(bucketCount).fill(0);
  const bucketCredits = Array<number>(bucketCount).fill(0);
  const bucketCounts = Array<number>(bucketCount).fill(0);
  const bucketUnpriced = Array<number>(bucketCount).fill(0);

  // Load live spendingCategory tree once (small lookup table) so any descendant
  // maps cleanly to its immediate child under `parentDrillCode` or `__direct_parent__`.
  const allCats = await getDb(db)
    .select({
      id: spendingCategory.id,
      shortcode: spendingCategory.shortcode,
      name: spendingCategory.name,
      emoji: spendingCategory.emoji,
      parentId: spendingCategory.parentId,
    })
    .from(spendingCategory)
    .where(notDeleted(spendingCategory));

  const byId = new Map(allCats.map((c) => [c.id as string, c]));
  const parentRow = allCats.find((c) => c.shortcode === parentDrillCode);

  const { totalsRows, overallRow, detailRows } =
    await executeExpenseDerivedBatch(
      db,
      {
        scope: allocationScope,
        where,
        expenseIds: expenseSelectionForWhere(where),
      },
      (prepared) => ({
        totalsRows: getDb(db)
          .select({
            bucketDay: bucketExpr,
            ...centsAggFields(),
          })
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(and(where, scopeCond, isNotNull(expense.date)))
          .groupBy(bucketExpr),
        overallRow: getDb(db)
          .select(centsAggFields())
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(and(where, scopeCond, isNotNull(expense.date))),
        detailRows: getDb(db)
          .select({
            bucketDay: bucketExpr,
            spendingCategoryId: sql<
              string | null
            >`allocation."spendingCategoryId"::text`,
            basis: sql<string>`allocation.basis`,
            ...centsAggFields(),
          })
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(and(where, scopeCond, isNotNull(expense.date)))
          .groupBy(
            bucketExpr,
            sql`allocation."spendingCategoryId"`,
            sql`allocation.basis`,
          ),
      }),
    );

  for (const r of totalsRows) {
    const idx = indexForBucketDay(r.bucketDay);
    if (idx === undefined) continue;
    bucketTotals[idx] =
      (bucketTotals[idx] ?? 0) + metricValueFromRow(metric, r);
    bucketGross[idx] = (bucketGross[idx] ?? 0) + r.grossCents;
    bucketCredits[idx] = (bucketCredits[idx] ?? 0) + r.creditsCents;
    bucketCounts[idx] = (bucketCounts[idx] ?? 0) + r.count;
    bucketUnpriced[idx] = (bucketUnpriced[idx] ?? 0) + r.unpricedCount;
  }

  const overall: PeriodTotals = overallRow[0] ?? {
    grossCents: 0,
    creditsCents: 0,
    netCents: 0,
    count: 0,
    unpricedCount: 0,
  };

  const grouped = new Map<string, CategoryBucketInput>();
  const ensureBucket = (
    key: string,
    label: string,
    emoji: string | null,
    drillFilter: Record<string, string> | null,
  ) => {
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        key,
        label,
        emoji,
        drillFilter,
        valuesCents: Array<number>(bucketCount).fill(0),
        count: 0,
        unpricedCount: 0,
      };
      grouped.set(key, entry);
    }
    return entry;
  };

  const parentId = parentRow ? (parentRow.id as string) : null;
  for (const r of detailRows as ParentDrillShareRow[]) {
    const idx = indexForBucketDay(r.bucketDay);
    if (idx === undefined) continue;

    let key: string;
    let label: string;
    let emoji: string | null = null;
    let drillFilter: Record<string, string> | null = null;

    if (r.basis === expenseLineKindSchema.enum.unclassified) {
      key = UNCLASSIFIED_BUCKET;
      label = "Unclassified";
      drillFilter = rootSpendingCategoryBucketFilter(
        UNCLASSIFIED_BUCKET,
      ) as Record<string, string>;
    } else if (!r.spendingCategoryId || !byId.has(r.spendingCategoryId)) {
      key = UNCATEGORIZED_BUCKET;
      label = "Uncategorized";
      drillFilter = rootSpendingCategoryBucketFilter(
        UNCATEGORIZED_BUCKET,
      ) as Record<string, string>;
    } else if (parentId && r.spendingCategoryId === parentId) {
      key = DIRECT_PARENT_BUCKET;
      label = `Direct ${parentRow!.name}`;
      emoji = parentRow!.emoji ?? null;
      drillFilter = {
        spendingCategory: parentRow!.shortcode,
        includeSubSpendingCategories: "false",
      };
    } else {
      let cursor = byId.get(r.spendingCategoryId)!;
      const visited = new Set<string>([cursor.id as string]);
      while (
        cursor.parentId &&
        (cursor.parentId as string) !== parentId &&
        byId.has(cursor.parentId as string) &&
        !visited.has(cursor.parentId as string)
      ) {
        visited.add(cursor.parentId as string);
        cursor = byId.get(cursor.parentId as string)!;
      }
      key = cursor.shortcode;
      label = cursor.name;
      emoji = cursor.emoji ?? null;
      drillFilter = {
        spendingCategory: cursor.shortcode,
        includeSubSpendingCategories: "true",
      };
    }

    const bucket = ensureBucket(key, label, emoji, drillFilter);
    bucket.valuesCents[idx] =
      (bucket.valuesCents[idx] ?? 0) + metricValueFromRow(metric, r);
    bucket.count += r.count;
    bucket.unpricedCount += r.unpricedCount;
  }

  return {
    bucketTotals,
    bucketGross,
    bucketCredits,
    bucketCounts,
    bucketUnpriced,
    overall,
    categories: [...grouped.values()],
  };
}

async function queryPeriodExpenseData(
  db: Database,
  ctx: PlotSourceContext,
  dateFrom: string,
  dateTo: string,
  spine: TimeSpine,
): Promise<{
  bucketTotals: number[];
  bucketGross: number[];
  bucketCredits: number[];
  bucketCounts: number[];
  bucketUnpriced: number[];
  overall: PeriodTotals;
  categories: CategoryBucketInput[];
}> {
  const filters = buildExpenseFilters(ctx, dateFrom, dateTo);
  const where = await expenseScaffold.prepareWhere(
    db,
    analyticsFilters(filters),
  );
  const allocationScope: ExpenseAllocationProjectScope | undefined =
    expenseAllocationScope(filters);
  const scopeCond = allocationScope
    ? expenseAllocationScopeConditionSql("allocation", allocationScope)
    : undefined;

  const bucketExpr =
    ctx.granularity === "month"
      ? sql<string>`to_char(${expense.date}, 'YYYY-MM')`
      : sql<string>`to_char(${expense.date}, 'YYYY-MM-DD')`;

  const groupBy = ctx.request.groupBy ?? null;
  const parentDrillCode =
    groupBy === "spendingCategory"
      ? (ctx.request.filters?.spendingCategoryParent ?? null)
      : null;
  const metric = ctx.request.metric as ExpenseMetricId;

  const indexForBucketDay = (bucketDay: string): number | undefined => {
    const key =
      ctx.granularity === "month"
        ? bucketDay.slice(0, 7)
        : bucketKeyForDate(bucketDay, ctx.granularity);
    return spine.indexByKey.get(key);
  };

  if (parentDrillCode) {
    return queryParentDrillExpenseData({
      db,
      ctx,
      metric,
      parentDrillCode,
      where,
      allocationScope,
      scopeCond,
      bucketExpr,
      spine,
      indexForBucketDay,
    });
  }

  const bucketCount = spine.buckets.length;
  const bucketTotals = Array<number>(bucketCount).fill(0);
  const bucketGross = Array<number>(bucketCount).fill(0);
  const bucketCredits = Array<number>(bucketCount).fill(0);
  const bucketCounts = Array<number>(bucketCount).fill(0);
  const bucketUnpriced = Array<number>(bucketCount).fill(0);

  // Standard (non-parent-drill) query: single batch read for totals + optional grouping.
  const charge = alias(purchase, "plotCharge");
  const derivedInput = {
    scope: allocationScope,
    where,
    expenseIds: expenseSelectionForWhere(where),
  };

  let totalsRows: Array<PeriodTotals & { bucketDay: string }>;
  let overallRow: PeriodTotals[];
  let groupedRows: ShareRow[] = [];

  if (!groupBy) {
    const batch = await executeExpenseDerivedBatch(
      db,
      derivedInput,
      (prepared) => ({
        totalsRows: getDb(db)
          .select({
            bucketDay: bucketExpr,
            ...centsAggFields(),
          })
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(and(where, scopeCond, isNotNull(expense.date)))
          .groupBy(sql`1`),
        overallRow: getDb(db)
          .select(centsAggFields())
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(and(where, scopeCond, isNotNull(expense.date))),
      }),
    );
    totalsRows = batch.totalsRows;
    overallRow = batch.overallRow;
  } else {
    const batch = await executeExpenseDerivedBatch(
      db,
      derivedInput,
      (prepared) => {
        const totalsQuery = getDb(db)
          .select({
            bucketDay: bucketExpr,
            ...centsAggFields(),
          })
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(and(where, scopeCond, isNotNull(expense.date)))
          .groupBy(sql`1`);

        const overallQuery = getDb(db)
          .select(centsAggFields())
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .where(and(where, scopeCond, isNotNull(expense.date)));

        let keyExpr: SQL<string | null>;
        let labelExpr: SQL<string | null>;

        if (groupBy === "spendingCategory") {
          keyExpr = rootSpendingCategoryKeySql;
          labelExpr = rootSpendingCategoryLabelSql;
        } else if (groupBy === "vendor") {
          keyExpr = sql<
            string | null
          >`coalesce(${vendor.shortcode}, '__unattributed_vendor__')`;
          labelExpr = sql<string | null>`coalesce(${vendor.name}, 'No vendor')`;
        } else if (groupBy === "project") {
          keyExpr = sql<
            string | null
          >`coalesce(${project.shortcode}, '__unattributed_project__')`;
          labelExpr = sql<
            string | null
          >`coalesce(${project.name}, 'No project')`;
        } else if (groupBy === "costType") {
          keyExpr = sql<
            string | null
          >`coalesce(allocation."costType", ${"__unspecified__"})`;
          labelExpr = sql<
            string | null
          >`coalesce(allocation."costType", ${"Unspecified"})`;
        } else {
          keyExpr = sql<
            string | null
          >`coalesce(allocation.trade, '__unallocated__')`;
          labelExpr = sql<
            string | null
          >`coalesce(allocation.trade, 'Unallocated')`;
        }

        const base = getDb(db)
          .select({
            bucketDay: bucketExpr,
            groupKey: keyExpr,
            groupLabel: labelExpr,
            ...centsAggFields(),
          })
          .from(expense)
          .innerJoin(
            prepared.allocations,
            sql`allocation."expenseId" = ${expense.id}`,
          )
          .$dynamic();

        const joined =
          groupBy === "spendingCategory"
            ? base
                .leftJoin(
                  rootSpendingCategoryJoins.roots.table,
                  rootSpendingCategoryJoins.roots.on,
                )
                .leftJoin(
                  rootSpendingCategoryJoins.root.table,
                  rootSpendingCategoryJoins.root.on,
                )
            : groupBy === "vendor"
              ? base
                  .leftJoin(
                    charge,
                    and(eq(expense.purchaseId, charge.id), notDeleted(charge)),
                  )
                  .leftJoin(
                    vendor,
                    and(eq(charge.vendorId, vendor.id), notDeleted(vendor)),
                  )
              : groupBy === "project"
                ? base.leftJoin(
                    project,
                    and(
                      sql`${project.id} = allocation."projectId"`,
                      notDeleted(project),
                    ),
                  )
                : base;

        return {
          totalsRows: totalsQuery,
          overallRow: overallQuery,
          groupedRows: joined
            .where(and(where, scopeCond, isNotNull(expense.date)))
            .groupBy(sql`1, 2, 3`),
        };
      },
    );
    totalsRows = batch.totalsRows;
    overallRow = batch.overallRow;
    groupedRows = batch.groupedRows as ShareRow[];
  }

  for (const r of totalsRows) {
    const idx = indexForBucketDay(r.bucketDay);
    if (idx === undefined) continue;
    bucketTotals[idx] =
      (bucketTotals[idx] ?? 0) + metricValueFromRow(metric, r);
    bucketGross[idx] = (bucketGross[idx] ?? 0) + r.grossCents;
    bucketCredits[idx] = (bucketCredits[idx] ?? 0) + r.creditsCents;
    bucketCounts[idx] = (bucketCounts[idx] ?? 0) + r.count;
    bucketUnpriced[idx] = (bucketUnpriced[idx] ?? 0) + r.unpricedCount;
  }

  const overall: PeriodTotals = overallRow[0] ?? {
    grossCents: 0,
    creditsCents: 0,
    netCents: 0,
    count: 0,
    unpricedCount: 0,
  };

  if (!groupBy) {
    return {
      bucketTotals,
      bucketGross,
      bucketCredits,
      bucketCounts,
      bucketUnpriced,
      overall,
      categories: [],
    };
  }

  const grouped = new Map<string, CategoryBucketInput>();
  for (const r of groupedRows as ShareRow[]) {
    const idx = indexForBucketDay(r.bucketDay);
    if (idx === undefined || !r.groupKey) continue;
    let entry = grouped.get(r.groupKey);
    if (!entry) {
      const rawLabel = r.groupLabel ?? r.groupKey;
      const label =
        groupBy === "costType" &&
        Object.prototype.hasOwnProperty.call(COST_TYPE_LABELS, r.groupKey)
          ? COST_TYPE_LABELS[r.groupKey as CostType]
          : rawLabel;
      entry = {
        key: r.groupKey,
        label,
        emoji: null,
        drillFilter: r.groupKey.startsWith("__")
          ? null
          : buildDrillFilter(groupBy, r.groupKey),
        valuesCents: Array<number>(bucketCount).fill(0),
        count: 0,
        unpricedCount: 0,
      };
      grouped.set(r.groupKey, entry);
    }
    entry.valuesCents[idx] =
      (entry.valuesCents[idx] ?? 0) + metricValueFromRow(metric, r);
    entry.count += r.count;
    entry.unpricedCount += r.unpricedCount;
  }

  if (groupBy === "spendingCategory" || groupBy === "project") {
    const emojis = await recordEmojiByCode(db, groupBy, grouped.keys());
    for (const [key, entry] of grouped) {
      entry.emoji = emojis.get(key) ?? null;
    }
  }

  return {
    bucketTotals,
    bucketGross,
    bucketCredits,
    bucketCounts,
    bucketUnpriced,
    overall,
    categories: [...grouped.values()],
  };
}

function cumulativeValues(values: readonly number[]): number[] {
  let running = 0;
  return values.map((v) => {
    running += v;
    return running;
  });
}

export async function runExpensePlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const db = ctx.operationContext.db;
  const metric = ctx.request.metric as ExpenseMetricId;
  const current = await queryPeriodExpenseData(
    db,
    ctx,
    ctx.dateFrom,
    ctx.dateTo,
    ctx.spine,
  );

  const previous =
    ctx.compareRange && ctx.compareSpine
      ? await queryPeriodExpenseData(
          db,
          ctx,
          ctx.compareRange.dateFrom,
          ctx.compareRange.dateTo,
          ctx.compareSpine,
        )
      : null;

  const groupBy = ctx.request.groupBy ?? null;

  if (!groupBy || metric === "spending_cumulative") {
    const rawValues =
      metric === "spending_cumulative"
        ? cumulativeValues(current.bucketTotals)
        : current.bucketTotals;
    const rawCompare = previous
      ? metric === "spending_cumulative"
        ? cumulativeValues(previous.bucketTotals)
        : previous.bucketTotals
      : null;

    const total =
      metric === "spending_cumulative"
        ? (rawValues.at(-1) ?? 0)
        : metric === "spending_count"
          ? current.overall.count
          : rawValues.reduce((sum, v) => sum + v, 0);

    const compareTotal = previous
      ? metric === "spending_cumulative"
        ? (rawCompare?.at(-1) ?? 0)
        : metric === "spending_count"
          ? previous.overall.count
          : (rawCompare?.reduce((sum, v) => sum + v, 0) ?? 0)
      : null;

    const colorToken =
      metric === "spending_credits"
        ? "var(--chart-positive)"
        : paletteTokenAt(ctx.seriesIndex);

    return {
      series: [
        {
          id: ctx.requestId,
          requestId: ctx.requestId,
          metric,
          label: ctx.descriptor.label,
          unit: ctx.descriptor.unit,
          missingPolicy: ctx.descriptor.missingPolicy,
          aggregation: ctx.descriptor.defaultAggregation,
          breakdownKey: null,
          breakdownLabel: null,
          emoji: null,
          colorToken,
          pattern: null,
          isRemainder: false,
          values: rawValues,
          compareValues: rawCompare
            ? pairCompareValues(rawCompare, ctx.spine.buckets.length)
            : null,
          total,
          compareTotal,
          count: current.overall.count,
          drillFilter: null,
          meta: {
            grossCents: current.overall.grossCents,
            creditsCents: current.overall.creditsCents,
            unpricedCount: current.overall.unpricedCount,
          },
        },
      ],
      warnings: [],
    };
  }

  // Grouped breakdown: reconcile Top-N + exact Other + reserved unresolved buckets.
  const topN = ctx.request.topN ?? 7;
  const reconciled = reconcileTopNCategories({
    categories: current.categories,
    bucketTotalsCents: current.bucketTotals,
    topN,
  });

  const previousByKey = new Map(
    (previous?.categories ?? []).map((c) => [c.key, c]),
  );

  // Build final series list, preserving prior-only reserved buckets (so
  // Uncategorized/Unclassified/Direct parent never silently fold into Other)
  // and computing exact reconciled prior-period Other = priorTotal - matched.
  const bucketCount = ctx.spine.buckets.length;
  const reconciledItems = [...reconciled.series];
  const presentKeys = new Set(reconciledItems.map((s) => s.key));

  if (previous) {
    for (const reservedKey of [
      DIRECT_PARENT_BUCKET,
      UNCATEGORIZED_BUCKET,
      UNCLASSIFIED_BUCKET,
      UNATTRIBUTED_VENDOR_BUCKET,
    ]) {
      if (presentKeys.has(reservedKey)) continue;
      const prevReserved = previousByKey.get(reservedKey);
      if (!prevReserved || prevReserved.valuesCents.every((v) => v === 0)) {
        continue;
      }
      const isUnresolved =
        reservedKey === UNCATEGORIZED_BUCKET ||
        reservedKey === UNCLASSIFIED_BUCKET ||
        reservedKey === UNATTRIBUTED_VENDOR_BUCKET;
      reconciledItems.push({
        key: prevReserved.key,
        label: prevReserved.label,
        emoji: prevReserved.emoji,
        drillFilter: prevReserved.drillFilter,
        valuesCents: Array<number>(bucketCount).fill(0),
        totalCents: 0,
        count: 0,
        unpricedCount: 0,
        isRemainder: isUnresolved,
        isUnresolved,
      });
      presentKeys.add(reservedKey);
    }
  }

  const matchedNonOtherKeys = new Set(
    reconciledItems
      .filter((item) => !(item.isRemainder && !item.isUnresolved))
      .map((item) => item.key),
  );

  const canPairCompareBuckets =
    previous !== null && previous.bucketTotals.length === bucketCount;
  const alignedPriorTotal =
    previous && canPairCompareBuckets ? previous.bucketTotals : null;

  const priorOtherValues =
    previous && alignedPriorTotal
      ? Array.from({ length: bucketCount }, (_, i) => {
          let matchedSum = 0;
          for (const key of matchedNonOtherKeys) {
            const prevCat = previousByKey.get(key);
            if (prevCat) {
              matchedSum += prevCat.valuesCents[i] ?? 0;
            }
          }
          return (alignedPriorTotal[i] ?? 0) - matchedSum;
        })
      : null;

  const fullPriorTotalCents = previous
    ? previous.bucketTotals.reduce((sum, v) => sum + v, 0)
    : 0;
  const fullPriorOtherTotalCents = previous
    ? (() => {
        let matchedSum = 0;
        for (const key of matchedNonOtherKeys) {
          const prevCat = previousByKey.get(key);
          if (prevCat) {
            matchedSum += prevCat.valuesCents.reduce((s, v) => s + v, 0);
          }
        }
        return fullPriorTotalCents - matchedSum;
      })()
    : 0;

  // If current had <= topN categories (no current Other row), but prior had
  // activity in omitted categories, emit a reconciled prior-only Other row so
  // the table's Prior column sums exactly to the KPI prior net.
  const hasOtherRow = reconciledItems.some(
    (item) => item.isRemainder && !item.isUnresolved,
  );
  if (
    !hasOtherRow &&
    previous &&
    (fullPriorOtherTotalCents !== 0 ||
      (priorOtherValues?.some((v) => v !== 0) ?? false))
  ) {
    const insertAt = reconciledItems.findIndex((item) => item.isUnresolved);
    const priorOnlyOther = {
      key: "__other__",
      label: "Other (prior only)",
      emoji: null,
      drillFilter: null,
      valuesCents: Array<number>(bucketCount).fill(0),
      totalCents: 0,
      count: null,
      unpricedCount: 0,
      isRemainder: true,
      isUnresolved: false,
    };
    if (insertAt >= 0) {
      reconciledItems.splice(insertAt, 0, priorOnlyOther);
    } else {
      reconciledItems.push(priorOnlyOther);
    }
  }

  let colorCounter = ctx.seriesIndex;
  const series: PlotSeriesOut[] = reconciledItems.map((item) => {
    const isUnresolved = item.isUnresolved;
    const colorToken = isUnresolved
      ? "var(--chart-gap)"
      : item.isRemainder
        ? "var(--chart-remainder)"
        : paletteTokenAt(colorCounter++);

    let compareValues: (number | null)[] | null = null;
    let compareTotal: number | null = null;
    if (previous) {
      if (item.isRemainder && !isUnresolved) {
        compareValues = priorOtherValues;
        compareTotal = fullPriorOtherTotalCents;
      } else {
        const prevMatch = previousByKey.get(item.key);
        compareValues = canPairCompareBuckets
          ? prevMatch
            ? [...prevMatch.valuesCents]
            : Array<number | null>(bucketCount).fill(0)
          : null;
        compareTotal = prevMatch
          ? prevMatch.valuesCents.reduce((sum, v) => sum + v, 0)
          : 0;
      }
    }

    return {
      id: `${ctx.requestId}:${item.key}`,
      requestId: ctx.requestId,
      metric,
      label: item.label,
      unit: ctx.descriptor.unit,
      missingPolicy: ctx.descriptor.missingPolicy,
      aggregation: ctx.descriptor.defaultAggregation,
      breakdownKey: item.key,
      breakdownLabel: item.label,
      emoji: item.emoji,
      colorToken,
      pattern: isUnresolved ? "hatch" : null,
      isRemainder: item.isRemainder,
      values: item.valuesCents,
      compareValues,
      total: item.totalCents,
      compareTotal,
      count: item.count,
      drillFilter: item.drillFilter,
      meta: {
        unpricedCount: item.unpricedCount,
        positiveShareDenominatorCents: reconciled.positiveGrossTotalCents,
      },
    };
  });

  return { series, warnings: [] };
}
