import { COST_TYPE_LABELS, type CostType } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type {
  PlotDrillFilter,
  PlotDrillTarget,
  PlotMetricId,
} from "@cubby/schemas/plot";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  executeExpenseDerivedBatch,
  type ExpenseDerivedBatchRead,
} from "~/domains/expense/server/repo/expense-derived-read";
import { expenseAllocationScopeConditionSql } from "~/domains/expense/server/repo/expense-project-allocation";
import {
  prepareExpenseDerivedRead,
  type PreparedExpenseDerivedRead,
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
import { textArrayParam } from "~/server/db/helpers/array-param";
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
  foldSeries,
  type BucketedFactGroup,
  type BucketedFacts,
} from "../fold";
import {
  DIRECT_PARENT_BUCKET,
  UNATTRIBUTED_VENDOR_BUCKET,
} from "../money-reconcile";
import { bucketKeyForDate, type TimeSpine } from "../spine";
import {
  sumNumbers,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type ExpenseMetricId = Extract<PlotMetricId, `expense.${string}`>;

interface ExpenseFactGroup extends BucketedFactGroup {
  count: number;
  meta: { grossCents: number; creditsCents: number; unpricedCount: number };
}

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
    case "expense.spending_gross":
      return row.grossCents;
    case "expense.spending_credits":
      return row.creditsCents;
    case "expense.spending_count":
      return row.count;
    case "expense.spending_net":
    case "expense.spending_cumulative":
      return row.netCents;
  }
}

const GROUP_FILTER_IDS = {
  vendor: "purchaseId",
  project: "projectId",
  spendingCategory: "spendingCategoryId",
  costType: "costType",
  trade: "trade",
} as const;

function categoryDrillFilters(key: string): PlotDrillFilter[] {
  const filter = rootSpendingCategoryBucketFilter(key);
  return Object.entries(filter).map(([name, value]) =>
    name === "spendingCategory"
      ? { id: "spendingCategoryId", value: [value] }
      : name === "includeSubSpendingCategories"
        ? { id: name, value: value === "true" }
        : { id: "lineKind", value: value.split(",") },
  );
}

function expenseDrill(
  ctx: PlotSourceContext,
  groupFilters: PlotDrillFilter[] = [],
): PlotDrillTarget {
  const f = ctx.request.filters;
  const filters = new Map<string, PlotDrillFilter>();
  const add = (id: string, value: PlotDrillFilter["value"] | undefined) => {
    if (value !== undefined) filters.set(id, { id, value });
  };
  const category = f?.spendingCategoryParent ?? f?.spendingCategory;
  if (category) {
    add("spendingCategoryId", [category]);
    add("includeSubSpendingCategories", true);
  }
  if (f?.vendor) add("purchaseId", [f.vendor]);
  if (f?.project) {
    add("projectId", [f.project]);
    add("includeSubProjects", true);
  }
  if (f?.costType) add("costType", f.costType.split(","));
  if (f?.lineKind) add("lineKind", f.lineKind.split(","));
  if (!f?.includeFuture) add("future", false);
  for (const group of groupFilters) {
    filters.set(group.id, group);
    if (group.id === "projectId") add("includeSubProjects", false);
  }

  const groupBy = ctx.request.groupBy;
  const pivotGroupBy =
    groupBy === "vendor"
      ? undefined
      : GROUP_FILTER_IDS[groupBy as keyof typeof GROUP_FILTER_IDS];
  return {
    entity: "expense",
    filters: [...filters.values()],
    supportsPivot: true,
    pivotGroupBy,
    dateFilterId: "date",
  };
}

function addShare(
  bucket: ExpenseFactGroup,
  index: number,
  metric: ExpenseMetricId,
  row: PeriodTotals,
) {
  bucket.values[index]! += metricValueFromRow(metric, row);
  bucket.count += row.count;
  bucket.meta.grossCents += row.grossCents;
  bucket.meta.creditsCents += row.creditsCents;
  bucket.meta.unpricedCount += row.unpricedCount;
}

async function queryParentDrillExpenseData(params: {
  db: Database;
  ctx: PlotSourceContext;
  metric: ExpenseMetricId;
  parentDrillCode: string;
  derivedRead: PreparedExpenseDerivedRead;
  scopeCond: SQL | undefined;
  bucketExpr: SQL<string>;
  spine: TimeSpine;
  indexForBucketDay: (bucketDay: string) => number | undefined;
}): Promise<BucketedFacts> {
  const {
    db,
    ctx,
    metric,
    parentDrillCode,
    derivedRead,
    scopeCond,
    bucketExpr,
    spine,
    indexForBucketDay,
  } = params;
  const { where } = derivedRead;
  const bucketCount = spine.buckets.length;
  const bucketTotals = Array<number>(bucketCount).fill(0);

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
    await executeExpenseDerivedBatch(db, derivedRead, (prepared) => ({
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
    }));

  const grouped = new Map<string, ExpenseFactGroup>();
  const parentId = parentRow ? (parentRow.id as string) : null;
  for (const r of detailRows) {
    const idx = indexForBucketDay(r.bucketDay);
    if (idx === undefined) continue;

    let key: string;
    let label: string;
    let emoji: string | null = null;
    let filters: PlotDrillFilter[];

    if (r.basis === expenseLineKindSchema.enum.unclassified) {
      key = UNCLASSIFIED_BUCKET;
      label = "Unclassified";
      filters = categoryDrillFilters(key);
    } else if (!r.spendingCategoryId || !byId.has(r.spendingCategoryId)) {
      key = UNCATEGORIZED_BUCKET;
      label = "Uncategorized";
      filters = categoryDrillFilters(key);
    } else if (parentRow && r.spendingCategoryId === parentId) {
      key = DIRECT_PARENT_BUCKET;
      label = `Direct ${parentRow.name}`;
      emoji = parentRow.emoji ?? null;
      filters = [
        { id: "spendingCategoryId", value: [parentRow.shortcode] },
        { id: "includeSubSpendingCategories", value: false },
      ];
    } else {
      let cursor = byId.get(r.spendingCategoryId)!;
      const visited = new Set<string>([cursor.id]);
      while (
        cursor.parentId &&
        (cursor.parentId as string) !== parentId &&
        byId.has(cursor.parentId) &&
        !visited.has(cursor.parentId)
      ) {
        visited.add(cursor.parentId);
        cursor = byId.get(cursor.parentId)!;
      }
      key = cursor.shortcode;
      label = cursor.name;
      emoji = cursor.emoji ?? null;
      filters = categoryDrillFilters(key);
    }

    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = {
        key,
        label,
        emoji,
        values: Array<number>(bucketCount).fill(0),
        count: 0,
        meta: { grossCents: 0, creditsCents: 0, unpricedCount: 0 },
        directParent: key === DIRECT_PARENT_BUCKET,
        resolution:
          key === UNCATEGORIZED_BUCKET || key === UNCLASSIFIED_BUCKET
            ? "unresolved"
            : undefined,
        drill: expenseDrill(ctx, filters),
      };
      grouped.set(key, bucket);
    }
    addShare(bucket, idx, metric, r);
  }

  return periodFacts(
    ctx,
    metric,
    bucketTotals,
    totalsRows,
    overallRow[0],
    grouped,
    indexForBucketDay,
  );
}

/** Direct child membership for a category breakdown scoped to a parent. */
function categoryChildren(parentCode: string) {
  return sql`(
    WITH RECURSIVE children(id, parent_id, bucket, visited) AS (
      SELECT c.id, c."parentId", ${DIRECT_PARENT_BUCKET}::text, ARRAY[c.id]
      FROM ${spendingCategory} c
      WHERE c.shortcode = ${parentCode} AND ${notDeleted("c")}
      UNION ALL
      SELECT c.id, c."parentId",
        CASE WHEN children.bucket = ${DIRECT_PARENT_BUCKET} THEN c.shortcode ELSE children.bucket END,
        children.visited || c.id
      FROM ${spendingCategory} c
      JOIN children ON children.id = c."parentId"
      WHERE ${notDeleted("c")} AND NOT c.id = ANY(children.visited)
    )
    SELECT id, bucket FROM children
  ) plot_category_children`;
}

function groupedExpenseShares(
  db: Database,
  prepared: ExpenseDerivedBatchRead,
  groupBy: NonNullable<PlotSourceContext["request"]["groupBy"]>,
  bucketExpr: SQL<string>,
  where: SQL | undefined,
  sparkline?: { keys: readonly string[]; categoryParent?: string },
) {
  const charge = alias(purchase, "plotCharge");
  let keyExpr: SQL<string | null>;
  let labelExpr: SQL<string | null>;

  const categoryParent =
    groupBy === "spendingCategory" ? sparkline?.categoryParent : undefined;
  if (categoryParent) {
    keyExpr = sql<
      string | null
    >`CASE WHEN allocation.basis = ${expenseLineKindSchema.enum.unclassified} THEN ${UNCLASSIFIED_BUCKET} ELSE plot_category_children.bucket END`;
    labelExpr = sql<string | null>`null::text`;
  } else if (groupBy === "spendingCategory") {
    keyExpr = rootSpendingCategoryKeySql;
    labelExpr = rootSpendingCategoryLabelSql;
  } else if (groupBy === "vendor") {
    keyExpr = sql<
      string | null
    >`coalesce(${vendor.shortcode}, ${UNATTRIBUTED_VENDOR_BUCKET})`;
    labelExpr = sql<string | null>`coalesce(${vendor.name}, 'No vendor')`;
  } else if (groupBy === "project") {
    keyExpr = sql<
      string | null
    >`coalesce(${project.shortcode}, '__unattributed_project__')`;
    labelExpr = sql<string | null>`coalesce(${project.name}, 'No project')`;
  } else if (groupBy === "costType") {
    keyExpr = sql<
      string | null
    >`coalesce(allocation."costType", ${"__unspecified__"})`;
    labelExpr = sql<
      string | null
    >`coalesce(allocation."costType", ${"Unspecified"})`;
  } else {
    keyExpr = sql<string | null>`coalesce(allocation.trade, '__unallocated__')`;
    labelExpr = sql<string | null>`coalesce(allocation.trade, 'Unallocated')`;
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

  const joined = categoryParent
    ? base.leftJoin(
        categoryChildren(categoryParent),
        sql`plot_category_children.id = allocation."spendingCategoryId"`,
      )
    : groupBy === "spendingCategory"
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

  return joined
    .where(
      and(
        where,
        isNotNull(expense.date),
        sparkline
          ? sql`${keyExpr} = ANY(${textArrayParam(sparkline.keys)})`
          : undefined,
      ),
    )
    .groupBy(sql`1, 2, 3`);
}

export async function readExpenseSparklineBuckets(
  ctx: PlotSourceContext,
  keys: readonly string[],
) {
  const { db } = ctx.operationContext;
  const prepared = await prepareExpenseDerivedRead(
    db,
    buildExpenseFilters(ctx, ctx.dateFrom, ctx.dateTo),
  );
  const { where, scope } = prepared;
  const scopeCond = scope
    ? expenseAllocationScopeConditionSql("allocation", scope)
    : undefined;
  const bucketExpr = sql<string>`date_trunc(${ctx.granularity}::text, ${expense.date}::timestamp)::date::text`;
  const { rows } = await executeExpenseDerivedBatch(db, prepared, (read) => ({
    rows: groupedExpenseShares(
      db,
      read,
      ctx.request.groupBy!,
      bucketExpr,
      and(where, scopeCond),
      {
        keys,
        categoryParent: ctx.request.filters?.spendingCategoryParent,
      },
    ),
  }));
  return rows.flatMap((row) =>
    row.groupKey === null || row.unpricedCount === row.count
      ? []
      : [
          {
            key: row.groupKey,
            day: row.bucketDay,
            value: metricValueFromRow(
              ctx.request.metric as ExpenseMetricId,
              row,
            ),
          },
        ],
  );
}

export async function readExactCategorySparklineBuckets(
  ctx: PlotSourceContext,
  keys: readonly string[],
) {
  // Match the category-spike population in the Finance anomalies report.
  const category = sql`coalesce(${expense.spendingCategoryId}, ${purchase.spendingCategoryId})`;
  const day = sql`coalesce(${expense.date}, ${purchase.date})`;
  return getDb(ctx.operationContext.db)
    .select({
      key: spendingCategory.shortcode,
      day: sql<string>`date_trunc(${ctx.granularity}::text, ${day}::timestamp)::date::text`,
      value: sql<number>`sum(${expense.cost})`.mapWith(Number),
    })
    .from(expense)
    .leftJoin(
      purchase,
      and(eq(expense.purchaseId, purchase.id), notDeleted(purchase)),
    )
    .innerJoin(spendingCategory, sql`${spendingCategory.id} = ${category}`)
    .where(
      and(
        notDeleted(expense),
        notDeleted(spendingCategory),
        actualExpense(),
        sql`${day} between ${ctx.dateFrom}::date and ${ctx.dateTo}::date`,
        sql`${spendingCategory.shortcode} = ANY(${textArrayParam(keys)})`,
      ),
    )
    .groupBy(sql`1, 2`)
    .having(sql`count(${expense.cost}) > 0`);
}

async function queryPeriodExpenseData(
  db: Database,
  ctx: PlotSourceContext,
  dateFrom: string,
  dateTo: string,
  spine: TimeSpine,
): Promise<BucketedFacts> {
  const derivedRead = await prepareExpenseDerivedRead(
    db,
    buildExpenseFilters(ctx, dateFrom, dateTo),
  );
  const { where, scope } = derivedRead;
  const scopeCond = scope
    ? expenseAllocationScopeConditionSql("allocation", scope)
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
      derivedRead,
      scopeCond,
      bucketExpr,
      spine,
      indexForBucketDay,
    });
  }

  const bucketCount = spine.buckets.length;
  const bucketTotals = Array<number>(bucketCount).fill(0);

  // Standard (non-parent-drill) query: single batch read for totals + optional grouping.
  let totalsRows: Array<PeriodTotals & { bucketDay: string }>;
  let overallRow: PeriodTotals[];
  let groupedRows: ShareRow[] = [];

  if (!groupBy) {
    const batch = await executeExpenseDerivedBatch(
      db,
      derivedRead,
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
      derivedRead,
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

        return {
          totalsRows: totalsQuery,
          overallRow: overallQuery,
          groupedRows: groupedExpenseShares(
            db,
            prepared,
            groupBy,
            bucketExpr,
            and(where, scopeCond),
          ),
        };
      },
    );
    totalsRows = batch.totalsRows;
    overallRow = batch.overallRow;
    groupedRows = batch.groupedRows;
  }

  const grouped = new Map<string, ExpenseFactGroup>();
  for (const r of groupedRows) {
    const idx = indexForBucketDay(r.bucketDay);
    if (idx === undefined || !r.groupKey) continue;
    let entry = grouped.get(r.groupKey);
    if (!entry) {
      const rawLabel = r.groupLabel ?? r.groupKey;
      const label =
        groupBy === "costType" && Object.hasOwn(COST_TYPE_LABELS, r.groupKey)
          ? COST_TYPE_LABELS[r.groupKey as CostType]
          : rawLabel;
      const key = r.groupKey;
      const unresolved =
        key.startsWith("__") ||
        key === UNCATEGORIZED_BUCKET ||
        key === UNCLASSIFIED_BUCKET;
      const groupFilters: PlotDrillFilter[] =
        groupBy === "spendingCategory"
          ? ctx.request.filters?.spendingCategory && !unresolved
            ? []
            : categoryDrillFilters(key)
          : [
              {
                id: GROUP_FILTER_IDS[groupBy as keyof typeof GROUP_FILTER_IDS],
                value: [unresolved ? FILTER_NONE : key],
              },
            ];
      entry = {
        key,
        label,
        values: Array<number>(bucketCount).fill(0),
        count: 0,
        meta: { grossCents: 0, creditsCents: 0, unpricedCount: 0 },
        resolution: unresolved ? "unresolved" : undefined,
        drill: expenseDrill(ctx, groupFilters),
      };
      grouped.set(key, entry);
    }
    addShare(entry, idx, metric, r);
  }

  if (groupBy === "spendingCategory" || groupBy === "project") {
    const emojis = await recordEmojiByCode(db, groupBy, grouped.keys());
    for (const [key, entry] of grouped) {
      entry.emoji = emojis.get(key) ?? null;
    }
  }

  return periodFacts(
    ctx,
    metric,
    bucketTotals,
    totalsRows,
    overallRow[0],
    grouped,
    indexForBucketDay,
  );
}

function periodFacts(
  ctx: PlotSourceContext,
  metric: ExpenseMetricId,
  bucketTotals: number[],
  totals: readonly (PeriodTotals & { bucketDay: string })[],
  overall: PeriodTotals | undefined,
  groups: ReadonlyMap<string, ExpenseFactGroup>,
  indexForBucketDay: (day: string) => number | undefined,
): BucketedFacts {
  for (const row of totals) {
    const index = indexForBucketDay(row.bucketDay);
    if (index !== undefined)
      bucketTotals[index]! += metricValueFromRow(metric, row);
  }
  return {
    bucketTotals:
      metric === "expense.spending_cumulative"
        ? cumulativeValues(bucketTotals)
        : bucketTotals,
    total:
      metric === "expense.spending_count"
        ? (overall?.count ?? 0)
        : sumNumbers(bucketTotals),
    count: overall?.count ?? 0,
    meta: {
      grossCents: overall?.grossCents ?? 0,
      creditsCents: overall?.creditsCents ?? 0,
      unpricedCount: overall?.unpricedCount ?? 0,
    },
    groups: [...groups.values()],
    drill: expenseDrill(ctx),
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

  return {
    series: foldSeries(ctx, current, {
      previous,
      reconcile: "exact",
      emitRollup: true,
      semanticTone:
        ctx.request.metric === "expense.spending_credits" ? "positive" : null,
    }),
    warnings: [],
  };
}
