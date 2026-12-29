import { expenseProductCategoryRemainderSchema } from "@cubby/schemas/expense-fields";
import { presenceFilter } from "@cubby/schemas/pagination";
/**
 * Complete, bounded aggregates for the interactive Expense analyzer.
 *
 * This module deliberately groups in PostgreSQL only. The browser's ledger is
 * paginated/infinite and is therefore never an analytical population. Every
 * query starts from the expense scaffold, the exact filter compiler the
 * ledger uses.
 */
import type {
  ExpenseAnalyzeAggregate,
  ExpenseAnalyzeBucket,
  ExpenseAnalyzeColumnDimension,
  ExpenseAnalyzeInput,
  ExpenseAnalyzeOut,
  ExpenseAnalyzeRowDimension,
  ExpenseAnalyzeSpendingCategoryRollup,
  ExpenseFacetCountsInput,
  ExpenseFacetCountsOut,
  ExpenseFilters,
} from "@cubby/schemas/project";
import { expenseFacetCountsOut } from "@cubby/schemas/project";
// oxlint-disable-next-line cubby/no-inline-display-format -- query bounds
import { endOfMonth, format, parseISO } from "date-fns";
import {
  and,
  eq,
  isNotNull,
  notExists,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { alias, type PgSelect } from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  executeExpenseDerivedBatch,
  executeExpenseDerivedBatches,
  type DerivedProjectionQuery,
  type ExpenseDerivedReadContext,
  type ExpenseDerivedBatchRead,
  expenseDerivedCostRead,
  expenseDerivedReadSql,
  expenseSelectionForWhere,
} from "~/domains/expense/server/repo/expense-derived-read";
import { effectiveExpenseProjectSql } from "~/domains/expense/server/repo/expense-inheritance";
import {
  expenseAllocationScopeConditionSql,
  type ExpenseAllocationProjectScope,
} from "~/domains/expense/server/repo/expense-project-allocation";
import { prepareGuestBeneficiaryExclusionWeightsSql } from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  EXPENSE_MONTH_BUCKET,
  expenseShareAggregateFields,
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
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { recordEmojiByCode } from "~/server/entity-kernel/repo/entity-emoji";

import {
  analyticsFilters,
  expenseScaffold,
  expenseAllocationScope,
} from "./lookup";
import {
  rootSpendingCategoryBucketFilter,
  rootSpendingCategoryJoins,
  rootSpendingCategoryKeySql,
  rootSpendingCategoryLabelSql,
} from "./spending-category-root";

const hasValue = sqlEnumConstant(
  presenceFilter.unwrap(),
  presenceFilter.unwrap().enum.has,
);
const noValue = sqlEnumConstant(
  presenceFilter.unwrap(),
  presenceFilter.unwrap().enum.none,
);

const ROW_LIMIT = 200;
const MONTH_COLUMN_LIMIT = 24;
const CELL_LIMIT = 1_000;
const PIVOT_MATRIX_CELL_LIMIT = 5_000;

type Dimension = ExpenseAnalyzeRowDimension | ExpenseAnalyzeColumnDimension;
type AggregateRow = {
  actual: number;
  committed: number;
  credits: number;
  net: number;
  count: number;
  unpricedCount?: number;
  suggestedNet?: number | null;
};
type BucketRow = AggregateRow & { key: string; label: string };
type CellRow = AggregateRow & { rowKey: string; columnKey: string | null };
type FacetId = ExpenseFacetCountsInput["facetIds"][number];

/**
 * The analyzer's closed set of axes. Project and vendor deliberately carry
 * their live-join requirement here: a dangling or soft-deleted relation is an
 * unattributed expense, not a bucket with a stale label.
 */
const dimensionSpecs = {
  // Trade and cost type are per-share: an adjustment follows its principals.
  trade: {
    key: sql<string>`allocation.trade`,
    label: sql<string>`allocation.trade`,
    relation: "allocation",
  },
  productCategory: {
    key: sql<string>`coalesce(allocation."productCategoryShortcode", '__' || allocation."productCategoryRemainder" || '__')`,
    label: sql<string>`coalesce(allocation."productCategoryName", CASE allocation."productCategoryRemainder"
      WHEN ${expenseProductCategoryRemainderSchema.enum.productless} THEN 'No Product'
      WHEN ${expenseProductCategoryRemainderSchema.enum.deleted_product} THEN 'Deleted Product'
      WHEN ${expenseProductCategoryRemainderSchema.enum.uncategorized_product} THEN 'Product without category'
      WHEN ${expenseProductCategoryRemainderSchema.enum.deleted_category} THEN 'Deleted Product Category'
      WHEN ${expenseProductCategoryRemainderSchema.enum.unknown_refund} THEN 'Unidentified refund'
      WHEN ${expenseProductCategoryRemainderSchema.enum.unclassified} THEN 'Unresolved receipt role'
      WHEN ${expenseProductCategoryRemainderSchema.enum.no_principal} THEN 'No principal line'
      WHEN ${expenseProductCategoryRemainderSchema.enum.unknown_allocation} THEN 'Unknown principal weights' END)`,
    relation: "allocation",
  },
  costType: {
    key: sql<string>`allocation."costType"`,
    label: sql<string>`allocation."costType"`,
    relation: "allocation",
  },
  month: {
    key: EXPENSE_MONTH_BUCKET,
    label: EXPENSE_MONTH_BUCKET,
    relation: "expense",
  },
  spendingCategory: {
    key: spendingCategory.shortcode,
    label: spendingCategory.name,
    relation: "spendingCategory",
  },
  project: { key: project.shortcode, label: project.name, relation: "project" },
  vendor: { key: vendor.shortcode, label: vendor.name, relation: "vendor" },
} as const satisfies Record<
  Dimension,
  {
    key: SQLWrapper;
    label: SQLWrapper;
    relation:
      | "expense"
      | "project"
      | "vendor"
      | "spendingCategory"
      | "allocation";
  }
>;

type Rollup = ExpenseAnalyzeSpendingCategoryRollup;

const rollsUp = (dimension: Dimension | null | undefined, rollup: Rollup) =>
  dimension === "spendingCategory" && rollup === "root";

/** A rolled-up category key is never null: it always names a bucket. */
const dimensionSpecFor = (dimension: Dimension, rollup: Rollup) =>
  rollsUp(dimension, rollup)
    ? {
        key: rootSpendingCategoryKeySql,
        label: rootSpendingCategoryLabelSql,
        relation: "allocation" as const,
      }
    : dimensionSpecs[dimension];

/** Scalar facets all share the same cardinality query and null label policy. */
const scalarFacetSpecs = {
  lineKind: { value: expense.lineKind },
  lineBasis: { value: expense.lineBasis },
  future: {
    value: sql<string>`case when ${expense.future} then 'true' else 'false' end`,
  },
  productPresence: {
    value: sql<string>`case when ${expense.productId} is null then ${noValue} else ${hasValue} end`,
  },
} as const satisfies Record<
  Exclude<FacetId, AllocatedFacetId | "project" | "vendor" | "orderIdPresence">,
  { value: SQLWrapper }
>;

type ScalarFacetId = keyof typeof scalarFacetSpecs;
type AllocatedFacetId = "trade" | "costType";

const isExpenseAllocatedFacet = (id: FacetId): id is AllocatedFacetId =>
  id === "trade" || id === "costType";

function isExpenseScalarFacet(
  id: FacetId,
): id is ScalarFacetId | AllocatedFacetId {
  return Object.hasOwn(scalarFacetSpecs, id) || isExpenseAllocatedFacet(id);
}

const zeroAggregate = (): ExpenseAnalyzeAggregate => ({
  actual: 0,
  committed: 0,
  credits: 0,
  net: 0,
  count: 0,
  unpricedCount: 0,
});

/** Present only when something is suggested, so an absent one never reads as $0. */
const suggestedNetOf = (...parts: { suggestedNet?: number | null }[]) => {
  const amounts = parts.flatMap(({ suggestedNet }) =>
    suggestedNet == null ? [] : [Number(suggestedNet)],
  );
  return amounts.length
    ? { suggestedNet: amounts.reduce((sum, amount) => sum + amount, 0) }
    : {};
};

const aggregate = (row: AggregateRow | undefined): ExpenseAnalyzeAggregate =>
  row
    ? {
        actual: Number(row.actual),
        committed: Number(row.committed),
        credits: Number(row.credits),
        net: Number(row.net),
        count: Number(row.count),
        unpricedCount: Number(row.unpricedCount ?? 0),
        ...suggestedNetOf(row),
      }
    : zeroAggregate();

const addAggregate = (
  left: ExpenseAnalyzeAggregate,
  right: ExpenseAnalyzeAggregate,
): ExpenseAnalyzeAggregate => ({
  actual: left.actual + right.actual,
  committed: left.committed + right.committed,
  credits: left.credits + right.credits,
  net: left.net + right.net,
  count: left.count + right.count,
  unpricedCount: left.unpricedCount + right.unpricedCount,
  ...suggestedNetOf(left, right),
});

const subtractAggregate = (
  left: ExpenseAnalyzeAggregate,
  right: ExpenseAnalyzeAggregate,
): ExpenseAnalyzeAggregate => ({
  actual: left.actual - right.actual,
  committed: left.committed - right.committed,
  credits: left.credits - right.credits,
  net: left.net - right.net,
  count: left.count - right.count,
  unpricedCount: left.unpricedCount - right.unpricedCount,
});

const bucketFilter = (
  dimension: Dimension,
  key: string,
  rollup: Rollup,
): ExpenseAnalyzeBucket["filter"] => {
  if (rollsUp(dimension, rollup)) return rootSpendingCategoryBucketFilter(key);
  const filter: ExpenseAnalyzeBucket["filter"] = {};
  switch (dimension) {
    case "trade":
      filter.trade = key;
      break;
    case "costType":
      filter.costType = key;
      break;
    case "productCategory":
      if (key.startsWith("__"))
        filter.productCategoryRemainder = key.slice(2, -2);
      else {
        filter.productCategory = key;
        filter.includeSubProductCategories = "false";
      }
      break;
    case "spendingCategory":
      filter.spendingCategory = key;
      break;
    case "project":
      filter.project = key;
      break;
    case "vendor":
      filter.vendor = key;
      break;
    case "month":
      filter.dateFrom = `${key}-01`;
      filter.dateTo = format(endOfMonth(parseISO(`${key}-01`)), "yyyy-MM-dd");
      break;
  }
  return filter;
};

const isAllocatedDimension = (dimension: Dimension) =>
  dimension === "project" ||
  dimension === "spendingCategory" ||
  dimension === "productCategory" ||
  dimension === "trade" ||
  dimension === "costType";

const unpricedCount = sql<number>`count(distinct ${expense.id}) filter (where ${expense.cost} IS NULL)::int`;

/** Null when no share of the group is a suggestion. */
const suggestedNet = sql<
  number | null
>`(sum(allocation."attributedCents"::bigint) filter (where allocation.suggested) / 100.0)::float`;

const allocatedSharesRelation = (
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) =>
  prepared?.allocations ??
  sql`(${expenseDerivedReadSql("shares", { scope: allocationScope })}) allocation`;

const allocatedScopeCondition = (
  allocationScope?: ExpenseAllocationProjectScope,
) =>
  allocationScope
    ? expenseAllocationScopeConditionSql("allocation", allocationScope)
    : undefined;

function withAllocatedDimensionJoins<T extends PgSelect>(
  qb: T,
  allocationScope: ExpenseAllocationProjectScope | undefined,
  prepared: ExpenseDerivedBatchRead | undefined,
  chargeAlias?: string,
) {
  const base = qb
    .innerJoin(
      allocatedSharesRelation(allocationScope, prepared),
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .leftJoin(
      project,
      and(sql`${project.id} = allocation."projectId"`, notDeleted(project)),
    )
    .leftJoin(
      spendingCategory,
      and(
        sql`${spendingCategory.id} = allocation."spendingCategoryId"`,
        notDeleted(spendingCategory),
      ),
    );
  const withRoots = <Q extends PgSelect>(query: Q) =>
    query
      .leftJoin(
        rootSpendingCategoryJoins.roots.table,
        rootSpendingCategoryJoins.roots.on,
      )
      .leftJoin(
        rootSpendingCategoryJoins.root.table,
        rootSpendingCategoryJoins.root.on,
      );
  if (!chargeAlias) return withRoots(base);
  const charge = alias(purchase, chargeAlias);
  return withRoots(
    base
      .leftJoin(
        charge,
        and(eq(expense.purchaseId, charge.id), notDeleted(charge)),
      )
      .leftJoin(
        vendor,
        and(eq(charge.vendorId, vendor.id), notDeleted(vendor)),
      ),
  );
}

function scopeAggregateQuery(
  db: Database,
  where: SQL | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  const read = prepared ?? expenseDerivedCostRead(db, allocationScope);
  return read.select({ ...read.aggregate, unpricedCount }).where(where);
}

function allocatedAggregateQuery(
  db: Database,
  where: SQL | undefined,
  shareCondition: SQL,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  return getDb(db)
    .select({ ...expenseShareAggregateFields(), unpricedCount })
    .from(expense)
    .innerJoin(
      allocatedSharesRelation(allocationScope, prepared),
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .where(
      and(where, shareCondition, allocatedScopeCondition(allocationScope)),
    );
}

function groupedDimensionQuery(
  db: Database,
  where: SQL | undefined,
  dimension: Dimension,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
  rollup: Rollup = "none",
) {
  const spec = dimensionSpecFor(dimension, rollup);
  if (isAllocatedDimension(dimension)) {
    return (
      withAllocatedDimensionJoins(
        getDb(db)
          .select({
            key: spec.key,
            label: spec.label,
            ...expenseShareAggregateFields(),
            unpricedCount,
            suggestedNet,
          })
          .from(expense)
          .$dynamic(),
        allocationScope,
        prepared,
      )
        .where(
          and(
            where,
            isNotNull(spec.key),
            allocatedScopeCondition(allocationScope),
          ),
        )
        // Bound vocabulary values receive new parameter indexes when repeated.
        // Group by the selected expressions so PostgreSQL compares one identity.
        .groupBy(sql`1`, sql`2`)
        .orderBy(sql`2`)
    );
  }
  const charge = alias(purchase, "analyzeDimensionCharge");
  const read = prepared ?? expenseDerivedCostRead(db, allocationScope);
  return read
    .select({
      key: spec.key,
      label: spec.label,
      ...read.aggregate,
      unpricedCount,
    })
    .leftJoin(
      project,
      and(eq(effectiveExpenseProjectSql(), project.id), notDeleted(project)),
    )
    .leftJoin(
      charge,
      and(eq(expense.purchaseId, charge.id), notDeleted(charge)),
    )
    .leftJoin(vendor, and(eq(charge.vendorId, vendor.id), notDeleted(vendor)))
    .where(
      spec.relation === "expense" ? where : and(where, isNotNull(spec.key)),
    )
    .groupBy(spec.key, spec.label)
    .orderBy(spec.label);
}

const keepsUncategorizedSpendingColumn = (
  rowDimension: ExpenseAnalyzeRowDimension,
  columnDimension: ExpenseAnalyzeColumnDimension | null | undefined,
  rollup: Rollup,
) =>
  rowDimension === "productCategory" &&
  columnDimension === "spendingCategory" &&
  rollup === "none";

function groupedCellsQuery(
  db: Database,
  where: SQL | undefined,
  rowDimension: ExpenseAnalyzeRowDimension,
  columnDimension: ExpenseAnalyzeColumnDimension,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
  rollup: Rollup = "none",
) {
  const row = dimensionSpecFor(rowDimension, rollup);
  const column = dimensionSpecFor(columnDimension, rollup);
  if (
    isAllocatedDimension(rowDimension) ||
    isAllocatedDimension(columnDimension)
  ) {
    return withAllocatedDimensionJoins(
      getDb(db)
        .select({
          rowKey: row.key,
          columnKey: column.key,
          ...expenseShareAggregateFields(),
          unpricedCount,
          suggestedNet,
        })
        .from(expense)
        .$dynamic(),
      allocationScope,
      prepared,
      "analyzeAllocatedCellCharge",
    )
      .where(
        and(
          where,
          row.relation !== "expense" ? isNotNull(row.key) : undefined,
          column.relation !== "expense" &&
            !keepsUncategorizedSpendingColumn(
              rowDimension,
              columnDimension,
              rollup,
            )
            ? isNotNull(column.key)
            : undefined,
          allocatedScopeCondition(allocationScope),
        ),
      )
      .groupBy(row.key, column.key)
      .orderBy(row.key, column.key);
  }
  const charge = alias(purchase, "analyzeCellCharge");
  const read = prepared ?? expenseDerivedCostRead(db, allocationScope);
  return read
    .select({
      rowKey: row.key,
      columnKey: column.key,
      ...read.aggregate,
      unpricedCount,
    })
    .leftJoin(
      project,
      and(eq(effectiveExpenseProjectSql(), project.id), notDeleted(project)),
    )
    .leftJoin(
      charge,
      and(eq(expense.purchaseId, charge.id), notDeleted(charge)),
    )
    .leftJoin(vendor, and(eq(charge.vendorId, vendor.id), notDeleted(vendor)))
    .where(
      and(
        where,
        row.relation !== "expense" ? isNotNull(row.key) : undefined,
        column.relation !== "expense" ? isNotNull(column.key) : undefined,
      ),
    )
    .groupBy(row.key, column.key)
    .orderBy(row.key, column.key);
}

/**
 * Distinct Expenses in an allocated grid. One adjustment split across several
 * buckets counts once in each, so summing cell counts would overstate the grid.
 */
function allocatedGridCountQuery(
  db: Database,
  where: SQL | undefined,
  rowDimension: ExpenseAnalyzeRowDimension,
  columnDimension: ExpenseAnalyzeColumnDimension | null | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
  rollup: Rollup = "none",
) {
  const countedColumn = keepsUncategorizedSpendingColumn(
    rowDimension,
    columnDimension,
    rollup,
  )
    ? null
    : columnDimension;
  const keys = [rowDimension, countedColumn]
    .filter((dimension) => dimension != null)
    .map((dimension) => dimensionSpecFor(dimension, rollup))
    .filter((spec) => spec.relation !== "expense")
    .map((spec) => isNotNull(spec.key));
  return withAllocatedDimensionJoins(
    getDb(db)
      .select({
        count: sql<number>`count(distinct ${expense.id})::int`,
        unpricedCount,
      })
      .from(expense)
      .$dynamic(),
    allocationScope,
    prepared,
    "analyzeGridCountCharge",
  ).where(and(where, ...keys, allocatedScopeCondition(allocationScope)));
}

export function previousExpenseFilters(filters: ExpenseFilters) {
  // The schema rejects unbounded comparison requests. This guard keeps the
  // repository sound for direct internal callers as well.
  if (!filters.dateFrom || !filters.dateTo) {
    throw new Error("Previous-period comparison requires dateFrom and dateTo");
  }
  const days = plainDateDaysBetween(filters.dateFrom, filters.dateTo) + 1;
  const dateTo = shiftPlainDate(filters.dateFrom, -1);
  const dateFrom = shiftPlainDate(filters.dateFrom, -days);
  return {
    filters: { ...filters, dateFrom, dateTo },
    range: { dateFrom, dateTo },
  };
}

function emptyExpenseFacetFilters(
  filters: ExpenseFilters,
  facet: ExpenseFacetCountsInput["facetIds"][number],
): ExpenseFilters {
  const copy = { ...filters };
  switch (facet) {
    case "costType":
      delete copy.costType;
      break;
    case "lineKind":
      delete copy.lineKind;
      break;
    case "lineBasis":
      delete copy.lineBasis;
      break;
    case "trade":
      delete copy.trade;
      break;
    case "future":
      delete copy.future;
      break;
    case "project":
      delete copy.projectId;
      delete copy.projectPresenceFilter;
      delete copy.includeSubProjects;
      break;
    case "productPresence":
      delete copy.productPresenceFilter;
      break;
    case "vendor":
      delete copy.vendorId;
      delete copy.purchaseIdPresenceFilter;
      break;
    case "orderIdPresence":
      delete copy.orderIdPresenceFilter;
      break;
  }
  return copy;
}

/**
 * SQL can only return populated groups. Preserve a currently-selected option
 * with a zero so a filtered-away chip remains intelligible and removable.
 */
function selectedExpenseFacetValues(
  filters: ExpenseFilters,
  facet: ExpenseFacetCountsInput["facetIds"][number],
): string[] {
  const asStrings = (value: string | string[] | undefined) =>
    value === undefined ? [] : [value].flat();
  const nullableSentinel = (value: "has" | "none" | undefined) =>
    value === "has" ? "__any__" : value === "none" ? "__none__" : undefined;
  switch (facet) {
    case "costType":
      return asStrings(filters.costType);
    case "lineKind":
      return asStrings(filters.lineKind);
    case "lineBasis":
      return asStrings(filters.lineBasis);
    case "trade":
      return asStrings(filters.trade);
    case "future":
      return filters.future === undefined ? [] : [String(filters.future)];
    case "project":
      return [
        ...asStrings(filters.projectId),
        nullableSentinel(filters.projectPresenceFilter),
      ].filter((value): value is string => value !== undefined);
    case "productPresence":
      return filters.productPresenceFilter
        ? [filters.productPresenceFilter]
        : [];
    case "vendor":
      return [
        ...asStrings(filters.vendorId),
        nullableSentinel(filters.purchaseIdPresenceFilter),
      ].filter((value): value is string => value !== undefined);
    case "orderIdPresence":
      return filters.orderIdPresenceFilter
        ? [filters.orderIdPresenceFilter]
        : [];
  }
}

function includeSelectedExpenseFacetZeroOptions(
  options: ExpenseFacetCountsOut["facets"][number]["options"],
  selected: string[],
) {
  const present = new Set(options.map((option) => option.value));
  return [
    ...options,
    ...selected
      .filter((value) => !present.has(value))
      .map((value) => ({ value, label: null, count: 0 })),
  ];
}

function scalarFacetQuery(
  db: Database,
  where: SQL | undefined,
  spec: (typeof scalarFacetSpecs)[keyof typeof scalarFacetSpecs],
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  const read = prepared ?? expenseDerivedCostRead(db, allocationScope);
  return read
    .select({
      value: spec.value,
      label: sql<string | null>`NULL::text`,
      count: sql<number>`count(*)::int`,
    })
    .where(where)
    .groupBy(spec.value);
}

/** A row counts once per distinct trade or cost type among its shares. */
function allocatedFacetQuery(
  db: Database,
  where: SQL | undefined,
  id: AllocatedFacetId,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  const value = dimensionSpecs[id].key;
  return getDb(db)
    .select({
      value,
      label: sql<string | null>`NULL::text`,
      count: sql<number>`count(distinct ${expense.id})::int`,
    })
    .from(expense)
    .innerJoin(
      allocatedSharesRelation(allocationScope, prepared),
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .where(
      and(where, isNotNull(value), allocatedScopeCondition(allocationScope)),
    )
    .groupBy(value);
}

/**
 * Facet entity buckets intentionally use the same live relation definition as
 * analyzer axes. Presence below remains raw-FK based, so it can distinguish a
 * linked row from no link without changing the existing filter semantics.
 */
function entityFacetQuery(
  db: Database,
  where: SQL | undefined,
  dimension: "project" | "vendor",
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  if (dimension === "project") {
    return getDb(db)
      .select({
        value: project.shortcode,
        label: project.name,
        count: sql<number>`count(distinct ${expense.id})::int`,
      })
      .from(expense)
      .innerJoin(
        allocatedSharesRelation(allocationScope, prepared),
        sql`allocation."expenseId" = ${expense.id}`,
      )
      .innerJoin(
        project,
        and(sql`${project.id} = allocation."projectId"`, notDeleted(project)),
      )
      .where(and(where, allocatedScopeCondition(allocationScope)))
      .groupBy(project.shortcode, project.name)
      .orderBy(project.name);
  }

  const spec = dimensionSpecs[dimension];
  const charge = alias(purchase, "facetDimensionCharge");
  const read = prepared ?? expenseDerivedCostRead(db, allocationScope);
  return read
    .select({
      value: spec.key,
      label: spec.label,
      count: sql<number>`count(*)::int`,
    })
    .leftJoin(
      charge,
      and(eq(expense.purchaseId, charge.id), notDeleted(charge)),
    )
    .leftJoin(vendor, and(eq(charge.vendorId, vendor.id), notDeleted(vendor)))
    .where(and(where, isNotNull(spec.key)))
    .groupBy(spec.key, spec.label)
    .orderBy(spec.label);
}

/**
 * A live vendor through a live purchase: the relationship the vendor filter's
 * Any value / No value reads, so a facet count matches the rows it selects.
 */
const hasLiveVendor = sql`EXISTS (
  SELECT 1 FROM "Purchase" p
  JOIN "Vendor" v ON v."id" = p."vendorId" AND ${notDeleted("v")}
  WHERE p."id" = ${expense.purchaseId} AND ${notDeleted("p")}
)`;

function vendorPresenceFacetQuery(
  db: Database,
  where: SQL | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  const read = prepared ?? expenseDerivedCostRead(db, allocationScope);
  return read
    .select({
      any: sql<number>`count(*) filter (where ${hasLiveVendor})::int`,
      none: sql<number>`count(*) filter (where NOT ${hasLiveVendor})::int`,
    })
    .where(where);
}

function projectPresenceFacetQuery(
  db: Database,
  where: SQL | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  return getDb(db)
    .select({
      any: sql<number>`count(distinct ${expense.id}) filter (where allocation."projectId" IS NOT NULL)::int`,
      none: sql<number>`count(distinct ${expense.id}) filter (where allocation."projectId" IS NULL)::int`,
    })
    .from(expense)
    .innerJoin(
      allocatedSharesRelation(allocationScope, prepared),
      sql`allocation."expenseId" = ${expense.id}`,
    )
    .where(where);
}

export type ExpenseAnalysisPeriod = {
  rows: BucketRow[];
  columns: BucketRow[];
  cells: CellRow[];
  scope: ExpenseAnalyzeAggregate;
  causes: ExpenseAnalysisCauses;
  /** Distinct Expenses in an allocated grid; absent when cells partition rows. */
  gridCount?: number;
  gridUnpricedCount?: number;
};

const asOneDimensionCells = (rows: BucketRow[]): CellRow[] =>
  rows.map(({ key, ...row }) => ({
    ...row,
    rowKey: key,
    columnKey: null,
  }));

export const loadExpenseAnalysisPeriod = async (
  db: Database,
  gridWhere: SQL | undefined,
  scopeWhere: SQL | undefined,
  rowDimension: ExpenseAnalyzeRowDimension,
  columnDimension: ExpenseAnalyzeColumnDimension | null | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  rollup: Rollup = "none",
): Promise<ExpenseAnalysisPeriod> => {
  const allocated =
    isAllocatedDimension(rowDimension) ||
    (columnDimension != null && isAllocatedDimension(columnDimension));
  const datedGridWhere =
    rowDimension === "month" || columnDimension === "month"
      ? and(gridWhere, isNotNull(expense.date))
      : gridWhere;
  const guestBeneficiaryWeightsSql =
    await prepareGuestBeneficiaryExclusionWeightsSql(db);
  const projections = await executeExpenseDerivedBatch(
    db,
    {
      scope: allocationScope,
      where: scopeWhere,
      expenseIds: expenseSelectionForWhere(
        gridWhere && scopeWhere ? or(gridWhere, scopeWhere) : undefined,
      ),
    },
    (read) => ({
      rows: groupedDimensionQuery(
        db,
        datedGridWhere,
        rowDimension,
        allocationScope,
        read,
        rollup,
      ),
      columns: groupedDimensionQuery(
        db,
        columnDimension ? datedGridWhere : sql`false`,
        columnDimension ?? "month",
        allocationScope,
        read,
        rollup,
      ),
      cells: groupedCellsQuery(
        db,
        columnDimension ? datedGridWhere : sql`false`,
        rowDimension,
        columnDimension ?? "month",
        allocationScope,
        read,
        rollup,
      ),
      scope: scopeAggregateQuery(db, scopeWhere, allocationScope, read),
      gridCount: allocatedGridCountQuery(
        db,
        allocated ? datedGridWhere : sql`false`,
        rowDimension,
        columnDimension,
        allocationScope,
        read,
        rollup,
      ),
      ...analysisCausesQueries(
        db,
        { rowDimension, columnDimension },
        scopeWhere,
        allocationScope,
        read,
      ),
    }),
    {
      guestBeneficiaryWeightsSql,
      suggested: [rowDimension, columnDimension].includes("spendingCategory"),
    },
  );
  const rows = projections.rows.map((row) => ({
    ...row,
    key: String(row.key),
    label: String(row.label),
  }));
  const columns = columnDimension
    ? projections.columns.map((row) => ({
        ...row,
        key: String(row.key),
        label: String(row.label),
      }))
    : [];
  const cells = columnDimension
    ? projections.cells.map((row) => ({ ...row, rowKey: String(row.rowKey) }))
    : asOneDimensionCells(rows);
  return {
    rows,
    columns,
    cells,
    scope: aggregate(projections.scope[0]),
    gridCount: allocated
      ? Number(projections.gridCount[0]?.count ?? 0)
      : undefined,
    gridUnpricedCount: allocated
      ? Number(projections.gridCount[0]?.unpricedCount ?? 0)
      : undefined,
    causes: analysisCausesFromRows(projections),
  };
};

const analysisLimitResult = (
  rowCount: number,
  columnCount: number,
  cellCount: number,
  columnDimension: ExpenseAnalyzeColumnDimension | null | undefined,
  rowDimension?: ExpenseAnalyzeRowDimension,
): ExpenseAnalyzeOut | null => {
  if (rowDimension !== "productCategory" && rowCount > ROW_LIMIT) {
    return {
      status: "too_large",
      reason: "row_limit",
      limit: ROW_LIMIT,
      observedAtLeast: rowCount,
    };
  }
  if (columnDimension === "month" && columnCount > MONTH_COLUMN_LIMIT) {
    return {
      status: "too_large",
      reason: "month_column_limit",
      limit: MONTH_COLUMN_LIMIT,
      observedAtLeast: columnCount,
    };
  }
  const isPivotMatrix =
    (rowDimension === "productCategory" &&
      columnDimension === "spendingCategory") ||
    (rowDimension === "project" && columnDimension != null);
  const effectiveCellLimit = isPivotMatrix
    ? PIVOT_MATRIX_CELL_LIMIT
    : CELL_LIMIT;
  if (
    cellCount > effectiveCellLimit &&
    !(rowDimension === "productCategory" && columnDimension == null)
  ) {
    return {
      status: "too_large",
      reason: "cell_limit",
      limit: effectiveCellLimit,
      observedAtLeast: cellCount,
    };
  }
  return null;
};

const mergeAnalysisCells = (
  currentRows: CellRow[],
  previousRows: CellRow[],
  hasComparison: boolean,
) => {
  const keyFor = (cell: CellRow) =>
    `${cell.rowKey}\u0000${cell.columnKey ?? ""}`;
  const current = new Map(currentRows.map((cell) => [keyFor(cell), cell]));
  const previous = new Map(previousRows.map((cell) => [keyFor(cell), cell]));
  const keys = new Set([...current.keys(), ...previous.keys()]);
  const cells = [...keys].map((key) => {
    const currentCell = current.get(key);
    const previousCell = previous.get(key);
    const exemplar = currentCell ?? previousCell;
    if (!exemplar) {
      throw new Error(`Expense analysis cell ${key} has no source row`);
    }
    return {
      rowKey: exemplar.rowKey,
      columnKey: exemplar.columnKey,
      current: aggregate(currentCell),
      previous: hasComparison ? aggregate(previousCell) : null,
    };
  });
  return { cells, count: keys.size };
};

const analysisCausesQueries = (
  db: Database,
  input: Pick<ExpenseAnalyzeInput, "rowDimension" | "columnDimension">,
  where: SQL | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) => {
  const liveCharge = alias(purchase, "analyzeLiveCharge");
  const missingVendor = notExists(
    getDb(db)
      .select({ id: liveCharge.id })
      .from(liveCharge)
      .innerJoin(
        vendor,
        and(eq(liveCharge.vendorId, vendor.id), notDeleted(vendor)),
      )
      .where(
        and(eq(liveCharge.id, expense.purchaseId), notDeleted(liveCharge)),
      ),
  );
  return {
    unallocated: allocatedAggregateQuery(
      db,
      input.rowDimension === "trade" || input.columnDimension === "trade"
        ? where
        : sql`false`,
      sql`allocation.trade IS NULL`,
      allocationScope,
      prepared,
    ),
    unattributedProject: allocatedAggregateQuery(
      db,
      input.rowDimension === "project" ? where : sql`false`,
      sql`allocation."projectId" IS NULL`,
      allocationScope,
      prepared,
    ),
    unattributedVendor: scopeAggregateQuery(
      db,
      input.rowDimension === "vendor" ? and(where, missingVendor) : sql`false`,
      allocationScope,
      prepared,
    ),
  };
};

const analysisCausesFromRows = (rows: {
  [K in keyof ReturnType<typeof analysisCausesQueries>]: ReturnType<
    typeof analysisCausesQueries
  >[K]["_"]["result"];
}) => ({
  unallocated: aggregate(rows.unallocated[0]),
  unattributedProject: aggregate(rows.unattributedProject[0]),
  unattributedVendor: aggregate(rows.unattributedVendor[0]),
});

export const loadExpenseAnalysisCauses = async (
  db: Database,
  input: ExpenseAnalyzeInput,
  where: SQL | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseAnalysisCauses,
): Promise<ExpenseAnalysisCauses> => {
  if (prepared) return prepared;
  const guestBeneficiaryWeightsSql =
    await prepareGuestBeneficiaryExclusionWeightsSql(db);
  return analysisCausesFromRows(
    await executeExpenseDerivedBatch(
      db,
      {
        scope: allocationScope,
        where,
        expenseIds: expenseSelectionForWhere(where),
      },
      (read) => analysisCausesQueries(db, input, where, allocationScope, read),
      { guestBeneficiaryWeightsSql },
    ),
  );
};

/** Axes whose bucket keys are shortcodes of records that carry an emoji. */
const markedDimensionEntities = {
  spendingCategory: "spendingCategory",
  productCategory: "productCategory",
  project: "project",
} as const satisfies Partial<Record<Dimension, string>>;

const isMarkedDimension = (
  dimension: Dimension | null | undefined,
): dimension is keyof typeof markedDimensionEntities =>
  dimension != null && Object.hasOwn(markedDimensionEntities, dimension);

const bucketEmoji = (
  db: Database,
  dimension: Dimension | null | undefined,
  rows: Map<string, BucketRow>,
) =>
  isMarkedDimension(dimension)
    ? recordEmojiByCode(db, markedDimensionEntities[dimension], rows.keys())
    : Promise.resolve(new Map<string, string | null>());

/** Bucket emoji for the grid's row and column axes, read once per analysis. */
export const loadAnalysisBucketEmoji = async (
  db: Database,
  input: Pick<ExpenseAnalyzeInput, "rowDimension" | "columnDimension">,
  grid: Pick<
    ReturnType<typeof buildExpenseAnalysisGrid>,
    "rowMap" | "columnMap"
  >,
) => {
  const [rows, columns] = await Promise.all([
    bucketEmoji(db, input.rowDimension, grid.rowMap),
    bucketEmoji(db, input.columnDimension, grid.columnMap),
  ]);
  return { rows, columns };
};
type AnalysisBucketEmoji = Awaited<ReturnType<typeof loadAnalysisBucketEmoji>>;

const projectAnalysisBuckets = (
  rows: Map<string, BucketRow>,
  dimension: Dimension,
  rollup: Rollup,
  emoji: ReadonlyMap<string, string | null>,
) =>
  [...rows.values()].map((row) => ({
    key: row.key,
    label: row.label,
    emoji: emoji.get(row.key) ?? null,
    filter: bucketFilter(dimension, row.key, rollup),
  }));

export type ExpenseAnalysisCauses = ReturnType<typeof analysisCausesFromRows>;
export type ExpenseAnalysisComparison = ReturnType<
  typeof previousExpenseFilters
> | null;

export const buildExpenseAnalysisGrid = (
  current: ExpenseAnalysisPeriod,
  previous: ExpenseAnalysisPeriod | null,
  comparison: ExpenseAnalysisComparison,
  columnDimension: ExpenseAnalyzeColumnDimension | null | undefined,
  rowDimension?: ExpenseAnalyzeRowDimension,
) => {
  const rowMap = new Map(
    [...current.rows, ...(previous?.rows ?? [])].map((row) => [row.key, row]),
  );
  const columnMap = new Map(
    [...current.columns, ...(previous?.columns ?? [])].map((row) => [
      row.key,
      row,
    ]),
  );
  const mergedCells = mergeAnalysisCells(
    current.cells,
    previous?.cells ?? [],
    comparison !== null,
  );
  const cells = mergedCells.cells;
  const withGridCount = (
    total: ExpenseAnalyzeAggregate,
    period: ExpenseAnalysisPeriod | null,
  ) =>
    period?.gridCount === undefined
      ? total
      : {
          ...total,
          count: period.gridCount,
          unpricedCount: period.gridUnpricedCount ?? total.unpricedCount,
        };
  const gridCurrent = withGridCount(
    cells.reduce(
      (total, cell) => addAggregate(total, cell.current),
      zeroAggregate(),
    ),
    current,
  );
  const gridPrevious = comparison
    ? withGridCount(
        cells.reduce(
          (total, cell) =>
            addAggregate(total, cell.previous ?? zeroAggregate()),
          zeroAggregate(),
        ),
        previous,
      )
    : null;
  return {
    rowMap,
    columnMap,
    cells,
    gridCurrent,
    gridPrevious,
    limitResult: analysisLimitResult(
      rowMap.size,
      columnMap.size,
      mergedCells.count,
      columnDimension,
      rowDimension,
    ),
  };
};

const analysisPair = (
  current: ExpenseAnalyzeAggregate,
  previous: ExpenseAnalyzeAggregate | null,
) => ({ current, previous });

const buildAnalysisReconciliation = (
  current: ExpenseAnalysisPeriod,
  previous: ExpenseAnalysisPeriod | null,
  grid: ReturnType<typeof buildExpenseAnalysisGrid>,
  currentCauses: ExpenseAnalysisCauses,
  previousCauses: ExpenseAnalysisCauses | null,
) => ({
  tail: analysisPair(
    subtractAggregate(current.scope, grid.gridCurrent),
    previous?.scope && grid.gridPrevious
      ? subtractAggregate(previous.scope, grid.gridPrevious)
      : null,
  ),
  causes: {
    unallocated: analysisPair(
      currentCauses.unallocated,
      previousCauses?.unallocated ?? null,
    ),
    unattributedProject: analysisPair(
      currentCauses.unattributedProject,
      previousCauses?.unattributedProject ?? null,
    ),
    unattributedVendor: analysisPair(
      currentCauses.unattributedVendor,
      previousCauses?.unattributedVendor ?? null,
    ),
  },
});

export const readyExpenseAnalysisOutput = (
  input: ExpenseAnalyzeInput,
  comparison: ExpenseAnalysisComparison,
  current: ExpenseAnalysisPeriod,
  previous: ExpenseAnalysisPeriod | null,
  grid: ReturnType<typeof buildExpenseAnalysisGrid>,
  currentCauses: ExpenseAnalysisCauses,
  previousCauses: ExpenseAnalysisCauses | null,
  emoji: AnalysisBucketEmoji,
): ExpenseAnalyzeOut => {
  return {
    status: "ready",
    rowDimension: input.rowDimension,
    columnDimension: input.columnDimension ?? null,
    comparison: {
      mode: input.comparison,
      previousRange: comparison?.range ?? null,
    },
    rows: projectAnalysisBuckets(
      grid.rowMap,
      input.rowDimension,
      input.spendingCategoryRollup,
      emoji.rows,
    ),
    columns: input.columnDimension
      ? projectAnalysisBuckets(
          grid.columnMap,
          input.columnDimension,
          input.spendingCategoryRollup,
          emoji.columns,
        )
      : [],
    cells: grid.cells,
    totals: {
      scope: analysisPair(current.scope, previous?.scope ?? null),
      grid: analysisPair(grid.gridCurrent, grid.gridPrevious),
    },
    reconciliation: buildAnalysisReconciliation(
      current,
      previous,
      grid,
      currentCauses,
      previousCauses,
    ),
  };
};

function orderIdFacetQuery(
  db: Database,
  where: SQL | undefined,
  allocationScope?: ExpenseAllocationProjectScope,
  prepared?: ExpenseDerivedBatchRead,
) {
  const charge = alias(purchase, "facetOrderCharge");
  const read = prepared ?? expenseDerivedCostRead(db, allocationScope);
  const value = sql<string>`case when ${charge.orderId} is null then ${noValue} else ${hasValue} end`;
  return read
    .select({
      value,
      label: sql<string | null>`NULL::text`,
      count: sql<number>`count(*)::int`,
    })
    .leftJoin(
      charge,
      and(eq(expense.purchaseId, charge.id), notDeleted(charge)),
    )
    .where(where)
    .groupBy(value);
}

const facetPresenceRows = z.array(
  z.object({ any: z.number(), none: z.number() }),
);
const facetOptionRows =
  expenseFacetCountsOut.shape.facets.element.shape.options;

export async function loadExpenseFacetCounts(
  db: Database,
  input: ExpenseFacetCountsInput,
): Promise<ExpenseFacetCountsOut> {
  const contexts: Record<string, ExpenseDerivedReadContext> = {};
  const preparedByFilters = new Map<
    string,
    Promise<ExpenseDerivedReadContext>
  >();
  for (const id of input.facetIds) {
    const filters = emptyExpenseFacetFilters(input.filters, id);
    const key = JSON.stringify(filters);
    let prepared = preparedByFilters.get(key);
    if (!prepared) {
      prepared = (async () => {
        const scope = expenseAllocationScope(filters);
        const where = await expenseScaffold.prepareWhere(
          db,
          analyticsFilters(filters),
        );
        return {
          scope,
          where,
          expenseIds: expenseSelectionForWhere(where),
        };
      })();
      preparedByFilters.set(key, prepared);
    }
    contexts[id] = await prepared;
  }
  if (input.facetIds.length === 0) return { facets: [] };
  const projected = await executeExpenseDerivedBatches(
    db,
    contexts,
    (reads) => {
      const queries: Record<string, DerivedProjectionQuery> = {};
      for (const id of input.facetIds) {
        const read = reads[id]!;
        const { where, scope } = read;
        const key = `rows_${id}`;
        if (isExpenseAllocatedFacet(id))
          queries[key] = allocatedFacetQuery(db, where, id, scope, read);
        else if (isExpenseScalarFacet(id))
          queries[key] = scalarFacetQuery(
            db,
            where,
            scalarFacetSpecs[id],
            scope,
            read,
          );
        else if (id === "project" || id === "vendor") {
          queries[key] = entityFacetQuery(db, where, id, scope, read);
          queries[`presence_${id}`] =
            id === "project"
              ? projectPresenceFacetQuery(db, where, scope, read)
              : vendorPresenceFacetQuery(db, where, scope, read);
        } else queries[key] = orderIdFacetQuery(db, where, scope, read);
      }
      return queries;
    },
  );
  return {
    facets: input.facetIds.map((id) => {
      let options = facetOptionRows.parse(projected[`rows_${id}`]);
      if (id === "project" || id === "vendor") {
        const [presence] = facetPresenceRows.parse(projected[`presence_${id}`]);
        options = [
          { value: "__any__", label: null, count: presence?.any ?? 0 },
          { value: "__none__", label: null, count: presence?.none ?? 0 },
          ...options,
        ];
      }
      return {
        id,
        options: includeSelectedExpenseFacetZeroOptions(
          options,
          selectedExpenseFacetValues(input.filters, id),
        ),
      };
    }),
  };
}
