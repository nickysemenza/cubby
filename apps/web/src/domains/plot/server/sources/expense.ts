import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { PlotGranularity, PlotSeriesRequest } from "@cubby/schemas/plot";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  executeExpenseDerivedBatch,
  executeExpenseDerivedBatches,
  type ExpenseDerivedBatchRead,
} from "~/domains/expense/server/repo/expense-derived-read";
import { expenseAllocationScopeConditionSql } from "~/domains/expense/server/repo/expense-project-allocation";
import {
  prepareExpenseDerivedRead,
  type PreparedExpenseDerivedRead,
} from "~/domains/expense/server/repo/lookup";
import {
  rootSpendingCategoryJoins,
  rootSpendingCategoryKeySql,
  rootSpendingCategoryLabelSql,
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";
import { formatCount } from "~/lib/number-format";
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
import { constraintViolation } from "~/server/errors/app-error";
import { requestedIdsSql } from "~/server/generic/list/repo/declared-filters";

import {
  UNALLOCATED_TRADE_BUCKET,
  UNATTRIBUTED_PROJECT_BUCKET,
  UNSPECIFIED_COST_TYPE_BUCKET,
  type ExpensePlotDimension,
  type ExpensePlotMetricId,
} from "../expense-drill";
import {
  MAX_EXPENSE_PIVOT_SQL_ROWS,
  materializeExpensePivotSeries,
  planExpensePivotTree,
  type ExpenseOtherCountLookup,
  type ExpenseOtherCountResult,
  type ExpenseOtherCountSpec,
  type ExpensePivotAggRow,
} from "../expense-pivot";
import { OTHER_BUCKET } from "../fold";
import {
  DIRECT_PARENT_BUCKET,
  UNATTRIBUTED_VENDOR_BUCKET,
} from "../money-reconcile";
import type { TimeSpine } from "../spine";
import type { PlotSourceContext, PlotSourceResult } from "../types";

export type ExpensePlotFilterInput = Pick<
  NonNullable<PlotSeriesRequest["filters"]>,
  | "spendingCategoryParent"
  | "spendingCategory"
  | "vendor"
  | "project"
  | "costType"
  | "lineKind"
  | "includeFuture"
>;

export type ResolvedExpenseCategoryScope =
  | { kind: "none" }
  | {
      kind: "category";
      shortcode: NonNullable<ExpensePlotFilterInput["spendingCategory"]>;
      /**
       * True when `spendingCategory` narrowed strictly inside `spendingCategoryParent`,
       * false when `spendingCategoryParent` itself is the effective scope (or when only
       * one category filter was supplied).
       */
      narrowedFromParent: boolean;
    }
  | { kind: "empty" };

/**
 * Resolve the hierarchical intersection of `spendingCategoryParent` and
 * `spendingCategory` against the live `SpendingCategory` tree so chart, pivot,
 * sparklines, drills, and rows share one exact scope.
 */
export async function resolveExpenseCategoryScope(
  db: Database,
  f: ExpensePlotFilterInput | undefined,
): Promise<ResolvedExpenseCategoryScope> {
  const parent = f?.spendingCategoryParent;
  const child = f?.spendingCategory;
  if (!parent && !child) {
    return { kind: "none" };
  }
  if (parent && !child) {
    return { kind: "category", shortcode: parent, narrowedFromParent: false };
  }
  if (!parent && child) {
    return { kind: "category", shortcode: child, narrowedFromParent: false };
  }
  if (parent === child) {
    return { kind: "category", shortcode: parent!, narrowedFromParent: false };
  }

  const [row] = await getDb(db)
    .select({
      childInParent: sql<boolean>`EXISTS (
        SELECT 1 FROM ${spendingCategory} c
        WHERE c.shortcode = ${child!}
          AND ${notDeleted("c")}
          AND c.id IN ${requestedIdsSql("spendingCategory", [parent!], true)}
      )`,
      parentInChild: sql<boolean>`EXISTS (
        SELECT 1 FROM ${spendingCategory} p
        WHERE p.shortcode = ${parent!}
          AND ${notDeleted("p")}
          AND p.id IN ${requestedIdsSql("spendingCategory", [child!], true)}
      )`,
    })
    .from(sql`(SELECT 1) _category_scope`);

  if (row?.childInParent) {
    return { kind: "category", shortcode: child!, narrowedFromParent: true };
  }
  if (row?.parentInChild) {
    return { kind: "category", shortcode: parent!, narrowedFromParent: false };
  }
  return { kind: "empty" };
}

export function buildExpensePlotFilters(
  f: ExpensePlotFilterInput | undefined,
  dateFrom: string,
  dateTo: string,
  resolvedCategoryScope?: ResolvedExpenseCategoryScope,
): ExpenseFilters {
  const filters: ExpenseFilters = {
    dateFrom,
    dateTo,
    future: f?.includeFuture ? undefined : false,
  };
  if (resolvedCategoryScope) {
    if (resolvedCategoryScope.kind === "category") {
      filters.spendingCategoryId = resolvedCategoryScope.shortcode;
      filters.includeSubSpendingCategories = true;
    }
  } else {
    const category = f?.spendingCategory ?? f?.spendingCategoryParent;
    if (category) {
      filters.spendingCategoryId = category;
      filters.includeSubSpendingCategories = true;
    }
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

/** Canonical SQL bucket key matching `spine.ts` (`YYYY-MM` or ISO Monday / day `YYYY-MM-DD`). */
function expensePlotBucketExpr(granularity: PlotGranularity): SQL<string> {
  if (granularity === "month") {
    return sql<string>`to_char(${expense.date}, 'YYYY-MM')`;
  }
  if (granularity === "week") {
    return sql<string>`to_char(date_trunc(${granularity}::text, ${expense.date}::timestamp), 'YYYY-MM-DD')`;
  }
  return sql<string>`to_char(${expense.date}, 'YYYY-MM-DD')`;
}

/** Allocation-grain sign predicate matching `grossCents` / `creditsCents` aggregations. */
export function expenseMetricSignCondition(
  metric: ExpensePlotMetricId,
): SQL | undefined {
  if (metric === "expense.spending_gross") {
    return sql`(allocation."attributedCents"::bigint > 0 AND (${actualExpense()} OR ${plannedExpense()}))`;
  }
  if (metric === "expense.spending_credits") {
    return sql`(allocation."attributedCents"::bigint < 0)`;
  }
  return undefined;
}

/** Direct child membership + labels for a category breakdown scoped to a parent. */
function categoryChildren(parentCode: string) {
  return sql`(
    WITH RECURSIVE children(id, parent_id, bucket, bucket_label, visited) AS (
      SELECT c.id, c."parentId", ${DIRECT_PARENT_BUCKET}::text, ('Direct ' || c.name)::text, ARRAY[c.id]
      FROM ${spendingCategory} c
      WHERE c.shortcode = ${parentCode} AND ${notDeleted("c")}
      UNION ALL
      SELECT c.id, c."parentId",
        CASE WHEN children.bucket = ${DIRECT_PARENT_BUCKET} THEN c.shortcode ELSE children.bucket END,
        CASE WHEN children.bucket = ${DIRECT_PARENT_BUCKET} THEN c.name ELSE children.bucket_label END,
        children.visited || c.id
      FROM ${spendingCategory} c
      JOIN children ON children.id = c."parentId"
      WHERE ${notDeleted("c")} AND NOT c.id = ANY(children.visited)
    )
    SELECT id, bucket, bucket_label FROM children
  ) plot_category_children`;
}

interface ExpenseDimensionSqlExpr {
  keyExpr: SQL<string>;
  labelExpr: SQL<string>;
}

const plotChargeAlias = alias(purchase, "plotCharge");

function expenseDimensionSql(
  dimension: ExpensePlotDimension,
  options?: { categoryParent?: string },
): ExpenseDimensionSqlExpr {
  if (dimension === "spendingCategory") {
    if (options?.categoryParent) {
      return {
        keyExpr: sql<string>`CASE
          WHEN allocation.basis = ${expenseLineKindSchema.enum.unclassified} THEN ${UNCLASSIFIED_BUCKET}
          WHEN plot_category_children.bucket IS NULL THEN ${UNCATEGORIZED_BUCKET}
          ELSE plot_category_children.bucket END`,
        labelExpr: sql<string>`CASE
          WHEN allocation.basis = ${expenseLineKindSchema.enum.unclassified} THEN 'Unclassified'
          WHEN plot_category_children.bucket IS NULL THEN 'Uncategorized'
          ELSE plot_category_children.bucket_label END`,
      };
    }
    return {
      keyExpr: rootSpendingCategoryKeySql,
      labelExpr: rootSpendingCategoryLabelSql,
    };
  }
  if (dimension === "vendor") {
    return {
      keyExpr: sql<string>`coalesce(${vendor.shortcode}, ${UNATTRIBUTED_VENDOR_BUCKET})`,
      labelExpr: sql<string>`coalesce(${vendor.name}, 'No vendor')`,
    };
  }
  if (dimension === "project") {
    return {
      keyExpr: sql<string>`coalesce(${project.shortcode}, ${UNATTRIBUTED_PROJECT_BUCKET})`,
      labelExpr: sql<string>`coalesce(${project.name}, 'No project')`,
    };
  }
  if (dimension === "costType") {
    return {
      keyExpr: sql<string>`coalesce(allocation."costType", ${UNSPECIFIED_COST_TYPE_BUCKET})`,
      labelExpr: sql<string>`coalesce(allocation."costType", 'Unspecified')`,
    };
  }
  return {
    keyExpr: sql<string>`coalesce(allocation.trade, ${UNALLOCATED_TRADE_BUCKET})`,
    labelExpr: sql<string>`coalesce(allocation.trade, 'Unallocated')`,
  };
}

/** Apply all joins needed by a set of expense plot dimensions (each table joined at most once). */
export function applyExpenseDimensionJoins<
  TQuery extends {
    leftJoin: (...args: never[]) => TQuery;
  },
>(
  base: TQuery,
  dimensions: readonly ExpensePlotDimension[],
  options?: { categoryParent?: string },
): TQuery {
  const join = (q: TQuery, table: unknown, on: SQL | undefined): TQuery =>
    (q.leftJoin as (t: unknown, cond: SQL | undefined) => TQuery)(table, on);
  const dimSet = new Set(dimensions);
  let query = base;
  if (dimSet.has("spendingCategory")) {
    if (options?.categoryParent) {
      query = join(
        query,
        categoryChildren(options.categoryParent),
        sql`plot_category_children.id = allocation."spendingCategoryId"`,
      );
    } else {
      query = join(
        query,
        rootSpendingCategoryJoins.roots.table,
        rootSpendingCategoryJoins.roots.on,
      );
      query = join(
        query,
        rootSpendingCategoryJoins.root.table,
        rootSpendingCategoryJoins.root.on,
      );
    }
  }
  if (dimSet.has("vendor")) {
    query = join(
      query,
      plotChargeAlias,
      and(
        eq(expense.purchaseId, plotChargeAlias.id),
        notDeleted(plotChargeAlias),
      ),
    );
    query = join(
      query,
      vendor,
      and(eq(plotChargeAlias.vendorId, vendor.id), notDeleted(vendor)),
    );
  }
  if (dimSet.has("project")) {
    query = join(
      query,
      project,
      and(sql`${project.id} = allocation."projectId"`, notDeleted(project)),
    );
  }
  return query;
}

/** SQL condition matching a single path segment (including exact `Other` complement). */
export function expensePathSegmentConditionSql(
  segment: {
    dimension: ExpensePlotDimension;
    key: string;
    excludedKeys?: readonly string[];
  },
  options?: { categoryParent?: string },
): SQL {
  const { keyExpr } = expenseDimensionSql(segment.dimension, options);
  if (segment.key === OTHER_BUCKET) {
    const excluded = segment.excludedKeys ?? [];
    if (excluded.length === 0) return sql`false`;
    return sql`NOT (${keyExpr} = ANY(${textArrayParam(excluded)}))`;
  }
  return sql`${keyExpr} = ${segment.key}`;
}

function pivotSourceSubquery(
  db: Database,
  prepared: ExpenseDerivedBatchRead,
  dimensions: readonly ExpensePlotDimension[],
  bucketExpr: SQL<string>,
  where: SQL | undefined,
  categoryParent?: string,
) {
  const d0 = dimensions[0]
    ? expenseDimensionSql(dimensions[0], { categoryParent })
    : null;
  const d1 = dimensions[1]
    ? expenseDimensionSql(dimensions[1], { categoryParent })
    : null;
  const d2 = dimensions[2]
    ? expenseDimensionSql(dimensions[2], { categoryParent })
    : null;

  const base = getDb(db)
    .select({
      bucketKey: bucketExpr.as("bucketKey"),
      expenseId: sql<string>`${expense.id}`.as("expenseId"),
      expenseCost: sql<number | null>`${expense.cost}`.as("expenseCost"),
      expenseFuture: sql<boolean>`${expense.future}`.as("expenseFuture"),
      attributedCents: sql<number>`allocation."attributedCents"::bigint`.as(
        "attributedCents",
      ),
      k0: (d0 ? d0.keyExpr : sql<string | null>`null::text`).as("k0"),
      l0: (d0 ? d0.labelExpr : sql<string | null>`null::text`).as("l0"),
      k1: (d1 ? d1.keyExpr : sql<string | null>`null::text`).as("k1"),
      l1: (d1 ? d1.labelExpr : sql<string | null>`null::text`).as("l1"),
      k2: (d2 ? d2.keyExpr : sql<string | null>`null::text`).as("k2"),
      l2: (d2 ? d2.labelExpr : sql<string | null>`null::text`).as("l2"),
    })
    .from(expense)
    .innerJoin(
      prepared.allocations,
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .$dynamic();

  return applyExpenseDimensionJoins(base, dimensions, { categoryParent })
    .where(and(where, isNotNull(expense.date)))
    .as("pivot_src");
}

function pivotAggFieldsFromSubquery() {
  return {
    grossCents:
      sql<number>`coalesce(sum(pivot_src."attributedCents") filter (where pivot_src."attributedCents" > 0 and (pivot_src."expenseFuture" = false or pivot_src."expenseFuture" = true)), 0)::bigint`
        .mapWith(Number)
        .as("grossCents"),
    creditsCents:
      sql<number>`coalesce(-sum(pivot_src."attributedCents") filter (where pivot_src."attributedCents" < 0), 0)::bigint`
        .mapWith(Number)
        .as("creditsCents"),
    netCents: sql<number>`coalesce(sum(pivot_src."attributedCents"), 0)::bigint`
      .mapWith(Number)
      .as("netCents"),
    grossCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."attributedCents" > 0 and (pivot_src."expenseFuture" = false or pivot_src."expenseFuture" = true))::int`
        .mapWith(Number)
        .as("grossCount"),
    creditsCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."attributedCents" < 0)::int`
        .mapWith(Number)
        .as("creditsCount"),
    netCount: sql<number>`count(distinct pivot_src."expenseId")::int`
      .mapWith(Number)
      .as("netCount"),
    unpricedCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."expenseCost" IS NULL)::int`
        .mapWith(Number)
        .as("unpricedCount"),
    futureCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."expenseFuture" = true)::int`
        .mapWith(Number)
        .as("futureCount"),
  };
}

function buildExpensePivotQuery(
  db: Database,
  prepared: ExpenseDerivedBatchRead,
  dimensions: readonly ExpensePlotDimension[],
  bucketExpr: SQL<string>,
  where: SQL | undefined,
  categoryParent?: string,
  previous = false,
) {
  const src = pivotSourceSubquery(
    db,
    prepared,
    dimensions,
    bucketExpr,
    where,
    categoryParent,
  );

  const depthExpr =
    dimensions.length === 0
      ? sql<number>`0::int`.mapWith(Number)
      : dimensions.length === 1
        ? sql<number>`(CASE WHEN GROUPING(pivot_src."k0") = 0 THEN 1 ELSE 0 END)::int`.mapWith(
            Number,
          )
        : dimensions.length === 2
          ? sql<number>`(CASE WHEN GROUPING(pivot_src."k1") = 0 THEN 2 WHEN GROUPING(pivot_src."k0") = 0 THEN 1 ELSE 0 END)::int`.mapWith(
              Number,
            )
          : sql<number>`(CASE WHEN GROUPING(pivot_src."k2") = 0 THEN 3 WHEN GROUPING(pivot_src."k1") = 0 THEN 2 WHEN GROUPING(pivot_src."k0") = 0 THEN 1 ELSE 0 END)::int`.mapWith(
              Number,
            );

  const groupingSets =
    dimensions.length === 0
      ? sql`GROUPING SETS ((pivot_src."bucketKey"), ())`
      : dimensions.length === 1
        ? sql`GROUPING SETS (
            (pivot_src."bucketKey"),
            (),
            (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0"),
            (pivot_src."k0", pivot_src."l0")
          )`
        : dimensions.length === 2
          ? sql`GROUPING SETS (
              (pivot_src."bucketKey"),
              (),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0"),
              (pivot_src."k0", pivot_src."l0"),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1"),
              (pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1")
            )`
          : sql`GROUPING SETS (
              (pivot_src."bucketKey"),
              (),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0"),
              (pivot_src."k0", pivot_src."l0"),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1"),
              (pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1"),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1", pivot_src."k2", pivot_src."l2"),
              (pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1", pivot_src."k2", pivot_src."l2")
            )`;

  return getDb(db)
    .select({
      previous: sql<boolean>`${previous}::boolean`.as("previous"),
      depth: depthExpr.as("depth"),
      bucketKey: sql<
        string | null
      >`CASE WHEN GROUPING(pivot_src."bucketKey") = 1 THEN NULL ELSE pivot_src."bucketKey" END`.as(
        "bucketKey",
      ),
      k0: (dimensions.length > 0
        ? sql<string | null>`pivot_src."k0"`
        : sql<null>`null::text`
      ).as("k0"),
      l0: (dimensions.length > 0
        ? sql<string | null>`pivot_src."l0"`
        : sql<null>`null::text`
      ).as("l0"),
      k1: (dimensions.length > 1
        ? sql<string | null>`pivot_src."k1"`
        : sql<null>`null::text`
      ).as("k1"),
      l1: (dimensions.length > 1
        ? sql<string | null>`pivot_src."l1"`
        : sql<null>`null::text`
      ).as("l1"),
      k2: (dimensions.length > 2
        ? sql<string | null>`pivot_src."k2"`
        : sql<null>`null::text`
      ).as("k2"),
      l2: (dimensions.length > 2
        ? sql<string | null>`pivot_src."l2"`
        : sql<null>`null::text`
      ).as("l2"),
      ...pivotAggFieldsFromSubquery(),
    })
    .from(src)
    .groupBy(groupingSets);
}

type RawPivotRow = {
  depth: number;
  bucketKey: string | null;
  k0: string | null;
  l0: string | null;
  k1: string | null;
  l1: string | null;
  k2: string | null;
  l2: string | null;
  grossCents: number;
  creditsCents: number;
  netCents: number;
  grossCount: number;
  creditsCount: number;
  netCount: number;
  unpricedCount: number;
  futureCount: number;
};

function toPivotAggRows(rows: readonly RawPivotRow[]): ExpensePivotAggRow[] {
  return rows.map((row) => {
    const keys: string[] = [];
    const labels: string[] = [];
    if (row.depth >= 1 && row.k0 !== null) {
      keys.push(row.k0);
      labels.push(row.l0 ?? row.k0);
    }
    if (row.depth >= 2 && row.k1 !== null) {
      keys.push(row.k1);
      labels.push(row.l1 ?? row.k1);
    }
    if (row.depth >= 3 && row.k2 !== null) {
      keys.push(row.k2);
      labels.push(row.l2 ?? row.k2);
    }
    return {
      depth: row.depth,
      bucketKey: row.bucketKey,
      keys,
      labels,
      grossCents: Number(row.grossCents),
      creditsCents: Number(row.creditsCents),
      netCents: Number(row.netCents),
      grossCount: Number(row.grossCount),
      creditsCount: Number(row.creditsCount),
      netCount: Number(row.netCount),
      unpricedCount: Number(row.unpricedCount),
      futureCount: Number(row.futureCount),
    };
  });
}

async function queryExactOtherCounts(params: {
  db: Database;
  derivedRead: PreparedExpenseDerivedRead;
  scopeCond: SQL | undefined;
  dimensions: readonly ExpensePlotDimension[];
  specs: readonly ExpenseOtherCountSpec[];
  metric: ExpensePlotMetricId;
  bucketExpr: SQL<string>;
  spine: TimeSpine;
  categoryParent?: string;
}): Promise<ExpenseOtherCountLookup> {
  const {
    db,
    derivedRead,
    scopeCond,
    dimensions,
    specs,
    metric,
    bucketExpr,
    spine,
    categoryParent,
  } = params;
  if (specs.length === 0) return new Map();

  const { rows } = await executeExpenseDerivedBatch(
    db,
    derivedRead,
    (prepared) => ({
      rows: buildBatchedOtherCountsQuery({
        db,
        prepared,
        dimensions,
        specs,
        bucketExpr,
        where: and(derivedRead.where, scopeCond),
        categoryParent,
      }),
    }),
  );

  const lookup = new Map<string, ExpenseOtherCountResult>();
  for (const spec of specs) {
    lookup.set(spec.otherId, {
      totalCount: 0,
      bucketCounts: Array<number>(spine.buckets.length).fill(0),
      grossCents: 0,
      creditsCents: 0,
      unpricedCount: 0,
      bucketUnpricedCounts: Array<number>(spine.buckets.length).fill(0),
      bucketFutureCounts: Array<number>(spine.buckets.length).fill(0),
    });
  }

  for (const row of rows) {
    const entry = lookup.get(row.otherId);
    if (!entry) continue;
    const cnt =
      metric === "expense.spending_gross"
        ? Number(row.grossCount)
        : metric === "expense.spending_credits"
          ? Number(row.creditsCount)
          : Number(row.netCount);
    if (row.bucketKey === null) {
      entry.totalCount = cnt;
      entry.grossCents = Number(row.grossCents);
      entry.creditsCents = Number(row.creditsCents);
      entry.unpricedCount = Number(row.unpricedCount);
    } else {
      const idx = spine.indexByKey.get(row.bucketKey);
      if (idx !== undefined) {
        entry.bucketCounts[idx] = cnt;
        entry.bucketUnpricedCounts![idx] = Number(row.unpricedCount);
        entry.bucketFutureCounts![idx] = Number(row.futureCount);
      }
    }
  }

  return lookup;
}

function buildBatchedOtherCountsQuery(params: {
  db: Database;
  prepared: ExpenseDerivedBatchRead;
  dimensions: readonly ExpensePlotDimension[];
  specs: readonly ExpenseOtherCountSpec[];
  bucketExpr: SQL<string>;
  where: SQL | undefined;
  categoryParent?: string;
}) {
  const { db, prepared, dimensions, specs, bucketExpr, where, categoryParent } =
    params;
  const specPayload = specs.map((spec) => ({
    other_id: spec.otherId,
    depth: spec.prefix.length,
    p0: spec.prefix[0]?.key ?? null,
    p1: spec.prefix[1]?.key ?? null,
    excluded: [...spec.excludedKeys],
  }));

  const src = pivotSourceSubquery(
    db,
    prepared,
    dimensions,
    bucketExpr,
    where,
    categoryParent,
  );

  const specTable = sql`jsonb_to_recordset(${JSON.stringify(specPayload)}::jsonb) AS other_spec(other_id text, depth int, p0 text, p1 text, excluded text[])`;
  const joinCond = sql`(
    (other_spec.depth = 0 AND cardinality(other_spec.excluded) > 0 AND NOT (pivot_src."k0" = ANY(other_spec.excluded)))
    OR (other_spec.depth = 1 AND pivot_src."k0" = other_spec.p0 AND cardinality(other_spec.excluded) > 0 AND NOT (pivot_src."k1" = ANY(other_spec.excluded)))
    OR (other_spec.depth = 2 AND pivot_src."k0" = other_spec.p0 AND pivot_src."k1" = other_spec.p1 AND cardinality(other_spec.excluded) > 0 AND NOT (pivot_src."k2" = ANY(other_spec.excluded)))
  )`;

  return getDb(db)
    .select({
      otherId: sql<string>`other_spec.other_id`,
      bucketKey: sql<
        string | null
      >`CASE WHEN GROUPING(pivot_src."bucketKey") = 1 THEN NULL ELSE pivot_src."bucketKey" END`.as(
        "bucketKey",
      ),
      ...pivotAggFieldsFromSubquery(),
    })
    .from(src)
    .innerJoin(specTable, joinCond)
    .groupBy(
      sql`GROUPING SETS ((other_spec.other_id, pivot_src."bucketKey"), (other_spec.other_id))`,
    );
}

function groupedExpenseSparklineQuery(
  db: Database,
  prepared: ExpenseDerivedBatchRead,
  groupBy: ExpensePlotDimension,
  bucketExpr: SQL<string>,
  where: SQL | undefined,
  sparkline: { keys: readonly string[]; categoryParent?: string },
) {
  const categoryParent =
    groupBy === "spendingCategory" ? sparkline.categoryParent : undefined;
  const { keyExpr } = expenseDimensionSql(groupBy, { categoryParent });

  const base = getDb(db)
    .select({
      bucketDay: bucketExpr,
      groupKey: keyExpr,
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
    })
    .from(expense)
    .innerJoin(
      prepared.allocations,
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .$dynamic();

  return applyExpenseDimensionJoins(base, [groupBy], { categoryParent })
    .where(
      and(
        where,
        isNotNull(expense.date),
        sql`${keyExpr} = ANY(${textArrayParam(sparkline.keys)})`,
      ),
    )
    .groupBy(sql`1, 2`);
}

export async function readExpenseSparklineBuckets(
  ctx: PlotSourceContext,
  keys: readonly string[],
) {
  const { db } = ctx.operationContext;
  const resolvedCategoryScope = await resolveExpenseCategoryScope(
    db,
    ctx.request.filters,
  );
  if (resolvedCategoryScope.kind === "empty") {
    return [];
  }
  const prepared = await prepareExpenseDerivedRead(
    db,
    buildExpensePlotFilters(
      ctx.request.filters,
      ctx.dateFrom,
      ctx.dateTo,
      resolvedCategoryScope,
    ),
  );
  const { where, scope } = prepared;
  const scopeCond = scope
    ? expenseAllocationScopeConditionSql("allocation", scope)
    : undefined;
  const bucketExpr = sql<string>`date_trunc(${ctx.granularity}::text, ${expense.date}::timestamp)::date::text`;
  const { rows } = await executeExpenseDerivedBatch(db, prepared, (read) => ({
    rows: groupedExpenseSparklineQuery(
      db,
      read,
      ctx.request.groupBy as ExpensePlotDimension,
      bucketExpr,
      and(where, scopeCond),
      {
        keys,
        categoryParent: ctx.request.filters?.spendingCategoryParent,
      },
    ),
  }));
  const metric = ctx.request.metric as ExpensePlotMetricId;
  return rows.flatMap((row) =>
    row.groupKey === null || row.unpricedCount === row.count
      ? []
      : [
          {
            key: row.groupKey,
            day: row.bucketDay,
            value:
              metric === "expense.spending_gross"
                ? row.grossCents
                : metric === "expense.spending_credits"
                  ? row.creditsCents
                  : metric === "expense.spending_count"
                    ? row.count
                    : row.netCents,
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

function resolveRequestedDimensions(
  ctx: PlotSourceContext,
): ExpensePlotDimension[] {
  if (ctx.request.dimensions && ctx.request.dimensions.length > 0) {
    return ctx.request.dimensions as ExpensePlotDimension[];
  }
  if (ctx.request.groupBy) {
    return [ctx.request.groupBy as ExpensePlotDimension];
  }
  return [];
}

export async function runExpensePlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const db = ctx.operationContext.db;
  const dimensions = resolveRequestedDimensions(ctx);
  const metric = ctx.request.metric as ExpensePlotMetricId;
  const categoryParent = dimensions.includes("spendingCategory")
    ? ctx.request.filters?.spendingCategoryParent
    : undefined;
  const bucketExpr = expensePlotBucketExpr(ctx.granularity);

  const resolvedCategoryScope = await resolveExpenseCategoryScope(
    db,
    ctx.request.filters,
  );
  if (resolvedCategoryScope.kind === "empty") {
    const plan = planExpensePivotTree({
      dimensions,
      metric,
      topN: ctx.request.topN ?? 7,
      spine: ctx.spine,
      compareSpine: ctx.compareSpine,
      currentRows: [],
      previousRows: ctx.compareRange && ctx.compareSpine ? [] : null,
    });
    return {
      series: materializeExpensePivotSeries({
        plan,
        ctx,
        resolvedCategoryScope,
      }),
      warnings: [],
    };
  }

  const currentDerived = await prepareExpenseDerivedRead(
    db,
    buildExpensePlotFilters(
      ctx.request.filters,
      ctx.dateFrom,
      ctx.dateTo,
      resolvedCategoryScope,
    ),
  );
  const currentScopeCond = currentDerived.scope
    ? expenseAllocationScopeConditionSql("allocation", currentDerived.scope)
    : undefined;

  const previousDerived =
    ctx.compareRange && ctx.compareSpine
      ? await prepareExpenseDerivedRead(
          db,
          buildExpensePlotFilters(
            ctx.request.filters,
            ctx.compareRange.dateFrom,
            ctx.compareRange.dateTo,
            resolvedCategoryScope,
          ),
        )
      : null;
  const previousScopeCond = previousDerived?.scope
    ? expenseAllocationScopeConditionSql("allocation", previousDerived.scope)
    : undefined;

  // Limit the combined projection before PostgreSQL serializes the batch.
  // Uneven periods can share the full budget without truncating either.
  const batch = await executeExpenseDerivedBatches(
    db,
    previousDerived
      ? { current: currentDerived, previous: previousDerived }
      : { current: currentDerived },
    (reads) => {
      const current = buildExpensePivotQuery(
        db,
        reads.current!,
        dimensions,
        bucketExpr,
        and(currentDerived.where, currentScopeCond),
        categoryParent,
      );
      const combined = previousDerived
        ? current.unionAll(
            buildExpensePivotQuery(
              db,
              reads.previous!,
              dimensions,
              bucketExpr,
              and(previousDerived.where, previousScopeCond),
              categoryParent,
              true,
            ),
          )
        : current;
      return { rows: combined.limit(MAX_EXPENSE_PIVOT_SQL_ROWS + 1) };
    },
  );
  if (batch.rows.length > MAX_EXPENSE_PIVOT_SQL_ROWS) {
    constraintViolation(
      `This expense pivot returned more than ${formatCount(MAX_EXPENSE_PIVOT_SQL_ROWS)} aggregated rows across the selected periods. Narrow the date range, add a filter, use fewer breakdown dimensions, or choose a coarser interval.`,
    );
  }
  const currentRows = toPivotAggRows(batch.rows.filter((row) => !row.previous));
  const previousRows = previousDerived
    ? toPivotAggRows(batch.rows.filter((row) => row.previous))
    : null;

  const plan = planExpensePivotTree({
    dimensions,
    metric,
    topN: ctx.request.topN ?? 7,
    spine: ctx.spine,
    compareSpine: ctx.compareSpine,
    currentRows,
    previousRows,
  });

  const [otherCounts, compareOtherCounts, emojiMap] = await Promise.all([
    queryExactOtherCounts({
      db,
      derivedRead: currentDerived,
      scopeCond: currentScopeCond,
      dimensions,
      specs: plan.otherCountSpecs,
      metric,
      bucketExpr,
      spine: ctx.spine,
      categoryParent,
    }),
    previousDerived &&
    ctx.compareSpine &&
    plan.compareOtherCountSpecs.length > 0
      ? queryExactOtherCounts({
          db,
          derivedRead: previousDerived,
          scopeCond: previousScopeCond,
          dimensions,
          specs: plan.compareOtherCountSpecs,
          metric,
          bucketExpr,
          spine: ctx.compareSpine,
          categoryParent,
        })
      : Promise.resolve(new Map<string, ExpenseOtherCountResult>()),
    loadPivotEmojis(db, plan.emojiLookups, categoryParent),
  ]);

  return {
    series: materializeExpensePivotSeries({
      plan,
      ctx,
      otherCounts,
      compareOtherCounts,
      emojis: emojiMap,
      resolvedCategoryScope,
    }),
    warnings: [],
  };
}

async function loadPivotEmojis(
  db: Database,
  lookups: ReadonlyArray<{
    dimension: "spendingCategory" | "project";
    key: string;
  }>,
  categoryParent?: string,
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const categoryKeys = lookups
    .filter((l) => l.dimension === "spendingCategory")
    .map((l) => l.key);
  const projectKeys = lookups
    .filter((l) => l.dimension === "project")
    .map((l) => l.key);

  if (categoryParent) {
    categoryKeys.push(categoryParent);
  }

  const [catEmojis, projEmojis] = await Promise.all([
    categoryKeys.length > 0
      ? recordEmojiByCode(db, "spendingCategory", categoryKeys)
      : Promise.resolve(new Map<string, string | null>()),
    projectKeys.length > 0
      ? recordEmojiByCode(db, "project", projectKeys)
      : Promise.resolve(new Map<string, string | null>()),
  ]);

  for (const [key, emoji] of catEmojis) {
    result.set(`spendingCategory:${key}`, emoji);
    if (categoryParent && key === categoryParent) {
      result.set(`spendingCategory:${DIRECT_PARENT_BUCKET}`, emoji);
    }
  }
  for (const [key, emoji] of projEmojis) {
    result.set(`project:${key}`, emoji);
  }
  return result;
}
