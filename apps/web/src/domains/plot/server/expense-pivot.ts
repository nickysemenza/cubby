import { COST_TYPE_LABELS, type CostType } from "@cubby/schemas/expense-fields";
import type { PlotSeriesOut } from "@cubby/schemas/plot";

import { householdLocalDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { constraintViolation } from "~/server/errors/app-error";

import {
  buildExpenseDrillTarget,
  isReservedExpenseKey,
  isUnresolvedExpenseKey,
  type ExpensePivotPathSegment,
  type ExpensePlotDimension,
  type ExpensePlotMetricId,
} from "./expense-drill";
import { OTHER_BUCKET, ROLLUP_BUCKET } from "./fold";
import { DIRECT_PARENT_BUCKET } from "./money-reconcile";
import type { ResolvedExpenseCategoryScope } from "./sources/expense";
import { pairCompareValues, type TimeSpine } from "./spine";
import { plotSeries, type PlotSourceContext } from "./types";

const MAX_EXPENSE_PIVOT_CELLS = 100_000;
const MAX_EXPENSE_PIVOT_OTHER_LOOKUPS = 10_000;
export const MAX_EXPENSE_PIVOT_SQL_ROWS = 50_000;
const MAX_EXPENSE_PIVOT_INPUT_GROUPS = 20_000;
export const EXACT_PIVOT_TOP_N = 10_000;

export interface ExpensePivotBounds {
  readonly maxCells?: number;
  readonly maxOtherLookups?: number;
  readonly maxInputRows?: number;
  readonly maxInputGroups?: number;
}

export interface ExpensePivotAggRow {
  /** Number of active dimension keys in this GROUPING SETS row (0..dimensions.length). */
  depth: number;
  /** Canonical bucket key (`YYYY-MM` or `YYYY-MM-DD`) for per-bucket rows, or `null` for whole-window rows. */
  bucketKey: string | null;
  /** Ordered dimension keys of length `depth`. */
  keys: readonly string[];
  /** Ordered dimension labels of length `depth`. */
  labels: readonly string[];
  grossCents: number;
  creditsCents: number;
  netCents: number;
  /** The part of the money that rests on AI suggestions; absent when none does. */
  suggested?: { grossCents: number; creditsCents: number };
  grossCount: number;
  creditsCount: number;
  netCount: number;
  unpricedCount: number;
  futureCount?: number;
}

export interface ExpenseOtherCountSpec {
  /** Stable identifier linking this spec back to its planned Other node. */
  otherId: string;
  /** Parent path prefix constraining this Other complement. */
  prefix: readonly ExpensePivotPathSegment[];
  /** Dimension whose kept + reserved keys are excluded. */
  dimension: ExpensePlotDimension;
  /** Kept named + reserved keys at `dimension` excluded from this Other complement. */
  excludedKeys: readonly string[];
}

export interface ExpenseOtherCountResult {
  totalCount: number;
  bucketCounts: number[];
  grossCents: number;
  creditsCents: number;
  unpricedCount: number;
  bucketUnpricedCounts?: number[];
  bucketFutureCounts?: number[];
}

export type ExpenseOtherCountLookup = ReadonlyMap<
  string,
  ExpenseOtherCountResult
>;

interface SparseBucketFact {
  value: number;
  sampleCount: number;
  unpricedCount: number;
  futureCount: number;
}

interface PivotNodeFacts {
  depth: number;
  path: ExpensePivotPathSegment[];
  buckets: Map<number, SparseBucketFact>;
  total: number;
  count: number;
  grossCents: number;
  creditsCents: number;
  unpricedCount: number;
  suggestedCents?: number;
  hasOverallRow: boolean;
}

interface PeriodPivotStore {
  bucketCount: number;
  nodes: Map<string, PivotNodeFacts>;
  childrenByParent: Map<string, Set<string>>;
}

interface PlannedPivotEntry {
  kind: "leaf" | "prefix_rollup" | "grand_total";
  role: PlotSeriesOut["role"];
  path: ExpensePivotPathSegment[] | null;
  values: number[];
  total: number;
  count: number | null;
  sampleCounts: number[] | null;
  bucketUnpricedCounts: number[];
  bucketFutureCounts: number[];
  compareValues: number[] | null;
  compareTotal: number | null;
  meta: {
    grossCents: number;
    creditsCents: number;
    unpricedCount: number;
    suggestedCents?: number;
    compareSuggested?: boolean;
  };
  otherId?: string;
  /** True when this Other node folds >= 2 groups and needs exact SQL count lookup. */
}

export interface PlannedExpensePivot {
  dimensions: readonly ExpensePlotDimension[];
  metric: ExpensePlotMetricId;
  entries: PlannedPivotEntry[];
  otherCountSpecs: ExpenseOtherCountSpec[];
  compareOtherCountSpecs: ExpenseOtherCountSpec[];
  emojiLookups: Array<{
    dimension: "spendingCategory" | "project";
    key: string;
  }>;
}

function metricValueForExpenseRow(
  metric: ExpensePlotMetricId,
  row: Pick<
    ExpensePivotAggRow,
    "grossCents" | "creditsCents" | "netCents" | "netCount"
  >,
): number {
  switch (metric) {
    case "expense.spending_gross":
      return row.grossCents;
    case "expense.spending_credits":
      return row.creditsCents;
    case "expense.spending_count":
      return row.netCount;
    case "expense.spending_net":
    case "expense.spending_cumulative":
      return row.netCents;
  }
}

/** The suggested cents within the metric's own total, or undefined for none. */
function suggestedCentsForExpenseRow(
  metric: ExpensePlotMetricId,
  { suggested }: Pick<ExpensePivotAggRow, "suggested">,
): number | undefined {
  if (!suggested) return undefined;
  if (metric === "expense.spending_gross")
    return suggested.grossCents || undefined;
  if (metric === "expense.spending_credits")
    return suggested.creditsCents || undefined;
  return suggested.grossCents - suggested.creditsCents;
}

const hasSuggested = (node: Pick<PivotNodeFacts, "suggestedCents">) =>
  node.suggestedCents !== undefined;

/**
 * Suggested cents belong to totals that make a category claim: one inside a
 * category, or the grand total of a category breakdown. The comparison period
 * only says whether it has any.
 */
function suggestedMeta(
  node: Pick<PivotNodeFacts, "path" | "suggestedCents">,
  prior: readonly PivotNodeFacts[],
) {
  if (
    node.path.length > 0 &&
    !node.path.some(({ dimension }) => dimension === "spendingCategory")
  )
    return {};
  return {
    ...(hasSuggested(node) && { suggestedCents: node.suggestedCents }),
    ...(prior.some(hasSuggested) && { compareSuggested: true }),
  };
}

function metricCountForExpenseRow(
  metric: ExpensePlotMetricId,
  row: Pick<ExpensePivotAggRow, "grossCount" | "creditsCount" | "netCount">,
): number {
  switch (metric) {
    case "expense.spending_gross":
      return row.grossCount;
    case "expense.spending_credits":
      return row.creditsCount;
    case "expense.spending_net":
    case "expense.spending_cumulative":
    case "expense.spending_count":
      return row.netCount;
  }
}

function formatExpenseDimensionLabel(
  dimension: ExpensePlotDimension,
  key: string,
  rawLabel: string | null | undefined,
): string {
  if (dimension === "costType" && Object.hasOwn(COST_TYPE_LABELS, key)) {
    return COST_TYPE_LABELS[key as CostType];
  }
  return rawLabel ?? key;
}

function encodeInternalPathKey(
  path: readonly Pick<ExpensePivotPathSegment, "dimension" | "key">[],
): string {
  return path.map((segment) => `${segment.dimension}=${segment.key}`).join("|");
}

function encodeWireBreakdownKey(
  dimensions: readonly ExpensePlotDimension[],
  path: readonly ExpensePivotPathSegment[],
): string {
  if (dimensions.length === 1 && path.length === 1) {
    return path[0]!.key;
  }
  return encodeInternalPathKey(path);
}

function zeroArray(length: number): number[] {
  return Array<number>(length).fill(0);
}

function hasNonZeroSparse(
  buckets: ReadonlyMap<number, SparseBucketFact>,
): boolean {
  for (const b of buckets.values()) {
    if (b.value !== 0 || b.sampleCount > 0) return true;
  }
  return false;
}

function hasMetricActivity(node: PivotNodeFacts): boolean {
  return node.total !== 0 || node.count > 0 || hasNonZeroSparse(node.buckets);
}

function denseValues(node: PivotNodeFacts, bucketCount: number): number[] {
  const out = zeroArray(bucketCount);
  for (const [idx, fact] of node.buckets) {
    out[idx] = fact.value;
  }
  return out;
}

function denseSampleCounts(
  node: PivotNodeFacts,
  bucketCount: number,
): number[] {
  const out = zeroArray(bucketCount);
  for (const [idx, fact] of node.buckets) {
    out[idx] = fact.sampleCount;
  }
  return out;
}

function denseBucketField(
  node: PivotNodeFacts,
  bucketCount: number,
  field: "unpricedCount" | "futureCount",
): number[] {
  const out = zeroArray(bucketCount);
  for (const [idx, fact] of node.buckets) {
    out[idx] = fact[field];
  }
  return out;
}

function cumulativeValues(values: readonly number[]): number[] {
  let running = 0;
  return values.map((v) => {
    running += v;
    return running;
  });
}

function emptyNode(path: ExpensePivotPathSegment[]): PivotNodeFacts {
  return {
    depth: path.length,
    path,
    buckets: new Map(),
    total: 0,
    count: 0,
    grossCents: 0,
    creditsCents: 0,
    unpricedCount: 0,
    hasOverallRow: false,
  };
}

function buildPeriodPivotStore(
  dimensions: readonly ExpensePlotDimension[],
  metric: ExpensePlotMetricId,
  spine: TimeSpine,
  rows: readonly ExpensePivotAggRow[],
  onNewNode?: (nodeCount: number) => void,
): PeriodPivotStore {
  const bucketCount = spine.buckets.length;
  const nodes = new Map<string, PivotNodeFacts>();
  const childrenByParent = new Map<string, Set<string>>();

  const ensureNode = (path: ExpensePivotPathSegment[]): PivotNodeFacts => {
    const id = encodeInternalPathKey(path);
    let node = nodes.get(id);
    if (!node) {
      onNewNode?.(nodes.size + 1);
      node = emptyNode(path);
      nodes.set(id, node);
      if (path.length > 0) {
        const parentId = encodeInternalPathKey(path.slice(0, -1));
        let children = childrenByParent.get(parentId);
        if (!children) {
          children = new Set<string>();
          childrenByParent.set(parentId, children);
        }
        children.add(id);
      }
    }
    return node;
  };

  // Always ensure the root (depth 0) node exists.
  ensureNode([]);

  for (const row of rows) {
    if (row.depth > dimensions.length) continue;
    const path: ExpensePivotPathSegment[] = [];
    for (let i = 0; i < row.depth; i++) {
      const dimension = dimensions[i]!;
      const key = row.keys[i];
      if (!key) continue;
      path.push({
        dimension,
        key,
        label: formatExpenseDimensionLabel(dimension, key, row.labels[i]),
      });
    }
    if (path.length !== row.depth) continue;

    const node = ensureNode(path);
    const val = metricValueForExpenseRow(metric, row);
    const cnt = metricCountForExpenseRow(metric, row);

    if (row.bucketKey === null) {
      node.total = val;
      node.count = cnt;
      node.grossCents = row.grossCents;
      node.creditsCents = row.creditsCents;
      node.unpricedCount = row.unpricedCount;
      node.suggestedCents = suggestedCentsForExpenseRow(metric, row);
      node.hasOverallRow = true;
    } else {
      const idx = spine.indexByKey.get(row.bucketKey);
      if (idx === undefined) continue;
      const existing = node.buckets.get(idx);
      if (existing) {
        existing.value += val;
        // Per-bucket rows are already grouped by canonical bucket key in SQL.
        existing.sampleCount = cnt;
        existing.unpricedCount = row.unpricedCount;
        existing.futureCount = row.futureCount ?? 0;
      } else {
        node.buckets.set(idx, {
          value: val,
          sampleCount: cnt,
          unpricedCount: row.unpricedCount,
          futureCount: row.futureCount ?? 0,
        });
      }
    }
  }

  for (const node of nodes.values()) {
    if (!node.hasOverallRow) {
      let sum = 0;
      let nonZeroBucketCount = 0;
      let lastNonZeroCount = 0;
      for (const fact of node.buckets.values()) {
        sum += fact.value;
        if (fact.sampleCount > 0) {
          nonZeroBucketCount += 1;
          lastNonZeroCount = fact.sampleCount;
        }
      }
      node.total = sum;
      // Never synthesize whole-window distinct count from buckets unless there is at most 1 non-zero bucket.
      if (nonZeroBucketCount <= 1) {
        node.count = lastNonZeroCount;
      }
    }
  }

  return { bucketCount, nodes, childrenByParent };
}

function subtractSparseBuckets(
  parentBuckets: ReadonlyMap<number, SparseBucketFact>,
  keptNodes: readonly PivotNodeFacts[],
): Map<number, number> {
  const diff = new Map<number, number>();
  for (const [idx, fact] of parentBuckets) {
    if (fact.value !== 0) diff.set(idx, fact.value);
  }
  for (const child of keptNodes) {
    for (const [idx, fact] of child.buckets) {
      if (fact.value === 0) continue;
      const next = (diff.get(idx) ?? 0) - fact.value;
      if (next === 0) {
        diff.delete(idx);
      } else {
        diff.set(idx, next);
      }
    }
  }
  return diff;
}

function denseFromSparseMap(
  values: ReadonlyMap<number, number>,
  bucketCount: number,
): number[] {
  const out = zeroArray(bucketCount);
  for (const [idx, val] of values) {
    out[idx] = val;
  }
  return out;
}

function sumSparseBucketField(
  nodes: readonly PivotNodeFacts[],
  bucketCount: number,
  field: "unpricedCount" | "futureCount",
): number[] {
  const out = zeroArray(bucketCount);
  for (const node of nodes) {
    for (const [idx, fact] of node.buckets) {
      const v = fact[field];
      if (v !== 0) out[idx]! += v;
    }
  }
  return out;
}

function computePreviousOther(params: {
  metric: ExpensePlotMetricId;
  previousParent: PivotNodeFacts | null;
  keptPreviousNodes: readonly PivotNodeFacts[];
  priorNonKeptChildren: readonly PivotNodeFacts[];
  keptKeyCount: number;
}): {
  sparseValues: Map<number, number> | null;
  total: number | null;
  needsCompareLookup: boolean;
} {
  const {
    metric,
    previousParent,
    keptPreviousNodes,
    priorNonKeptChildren,
    keptKeyCount,
  } = params;
  if (!previousParent) {
    return { sparseValues: null, total: null, needsCompareLookup: false };
  }
  if (metric !== "expense.spending_count") {
    return {
      sparseValues: subtractSparseBuckets(
        previousParent.buckets,
        keptPreviousNodes,
      ),
      total:
        previousParent.total -
        keptPreviousNodes.reduce((sum, node) => sum + node.total, 0),
      needsCompareLookup: false,
    };
  }
  if (priorNonKeptChildren.length === 0) {
    return {
      sparseValues: new Map(),
      total: 0,
      needsCompareLookup: false,
    };
  }
  if (priorNonKeptChildren.length === 1) {
    const only = priorNonKeptChildren[0]!;
    const sparseValues = new Map<number, number>();
    for (const [idx, fact] of only.buckets) {
      if (fact.value !== 0) sparseValues.set(idx, fact.value);
    }
    return {
      sparseValues,
      total: only.total,
      needsCompareLookup: false,
    };
  }
  if (keptKeyCount === 0) {
    const sparseValues = new Map<number, number>();
    for (const [idx, fact] of previousParent.buckets) {
      if (fact.value !== 0) sparseValues.set(idx, fact.value);
    }
    return {
      sparseValues,
      total: previousParent.total,
      needsCompareLookup: false,
    };
  }
  return { sparseValues: null, total: null, needsCompareLookup: true };
}

export function planExpensePivotTree(input: {
  dimensions: readonly ExpensePlotDimension[];
  metric: ExpensePlotMetricId;
  topN: number;
  spine: TimeSpine;
  compareSpine: TimeSpine | null;
  currentRows: readonly ExpensePivotAggRow[];
  previousRows: readonly ExpensePivotAggRow[] | null;
  bounds?: ExpensePivotBounds;
}): PlannedExpensePivot {
  const {
    dimensions,
    metric,
    topN,
    spine,
    compareSpine,
    currentRows,
    previousRows,
    bounds,
  } = input;
  const maxCells = bounds?.maxCells ?? MAX_EXPENSE_PIVOT_CELLS;
  const maxOtherLookups =
    bounds?.maxOtherLookups ?? MAX_EXPENSE_PIVOT_OTHER_LOOKUPS;
  const maxInputRows = bounds?.maxInputRows ?? MAX_EXPENSE_PIVOT_SQL_ROWS;
  const maxInputGroups =
    bounds?.maxInputGroups ?? MAX_EXPENSE_PIVOT_INPUT_GROUPS;
  const windowSize = Math.max(
    1,
    spine.buckets.length + (compareSpine ? compareSpine.buckets.length : 0),
  );
  const maxSeries = Math.floor(maxCells / windowSize);

  const assertSeriesBudget = (projectedSeries: number) => {
    if (projectedSeries * windowSize > maxCells) {
      const remedy =
        topN >= EXACT_PIVOT_TOP_N
          ? "Turn off exact pivot, narrow the date range, add a filter, use fewer breakdown dimensions, or choose a coarser interval."
          : "Narrow the date range, add a filter, use fewer breakdown dimensions, lower topN, or choose a coarser interval.";
      constraintViolation(
        `This expense pivot exceeds the ${formatCount(maxCells)}-cell limit (more than ${formatCount(maxSeries)} series across ${windowSize} buckets). ${remedy}`,
      );
    }
  };

  const assertOtherLookupBudget = (projectedLookups: number) => {
    if (projectedLookups > maxOtherLookups) {
      constraintViolation(
        `This expense pivot requires more than ${maxOtherLookups} exact Other-group lookups across ${dimensions.length} dimensions. Lower topN, use fewer breakdown dimensions, narrow the date range, or add a filter.`,
      );
    }
  };

  const totalInputRows = currentRows.length + (previousRows?.length ?? 0);
  if (totalInputRows > maxInputRows) {
    constraintViolation(
      `This expense pivot exceeds the ${formatCount(maxInputRows)}-row input limit across ${windowSize} buckets. Narrow the date range, add a filter, use fewer breakdown dimensions, or choose a coarser interval.`,
    );
  }

  const assertInputGroupBudget = (nodeCount: number) => {
    if (nodeCount > maxInputGroups) {
      constraintViolation(
        `This expense pivot exceeds the ${formatCount(maxInputGroups)}-group input limit across ${windowSize} buckets. Narrow the date range, add a filter, use fewer breakdown dimensions, or choose a coarser interval.`,
      );
    }
  };

  const current = buildPeriodPivotStore(
    dimensions,
    metric,
    spine,
    currentRows,
    (nodeCount) => {
      assertInputGroupBudget(nodeCount);
      if (dimensions.length > 0 && topN >= EXACT_PIVOT_TOP_N) {
        assertSeriesBudget(nodeCount);
      }
    },
  );
  const previous =
    previousRows && compareSpine
      ? buildPeriodPivotStore(
          dimensions,
          metric,
          compareSpine,
          previousRows,
          assertInputGroupBudget,
        )
      : null;

  const entries: PlannedPivotEntry[] = [];
  const otherCountSpecs: ExpenseOtherCountSpec[] = [];
  const compareOtherCountSpecs: ExpenseOtherCountSpec[] = [];
  const emojiKeySet = new Set<string>();
  const emojiLookups: PlannedExpensePivot["emojiLookups"] = [];

  const registerEmoji = (segment: ExpensePivotPathSegment) => {
    if (
      (segment.dimension === "spendingCategory" ||
        segment.dimension === "project") &&
      !isUnresolvedExpenseKey(segment.key) &&
      segment.key !== OTHER_BUCKET &&
      segment.key !== DIRECT_PARENT_BUCKET
    ) {
      const tag = `${segment.dimension}:${segment.key}`;
      if (!emojiKeySet.has(tag)) {
        emojiKeySet.add(tag);
        emojiLookups.push({ dimension: segment.dimension, key: segment.key });
      }
    }
  };

  const rootCurrent = current.nodes.get("")!;
  const rootPrevious = previous?.nodes.get("") ?? null;

  if (dimensions.length === 0) {
    assertSeriesBudget(1);
    const rootDenseValues = denseValues(rootCurrent, current.bucketCount);
    const values =
      metric === "expense.spending_cumulative"
        ? cumulativeValues(rootDenseValues)
        : rootDenseValues;
    const prevDenseValues =
      rootPrevious && previous
        ? denseValues(rootPrevious, previous.bucketCount)
        : null;
    const prevValues = prevDenseValues
      ? metric === "expense.spending_cumulative"
        ? cumulativeValues(prevDenseValues)
        : prevDenseValues
      : null;
    entries.push({
      kind: "grand_total",
      role: "named",
      path: null,
      values,
      total:
        metric === "expense.spending_count"
          ? rootCurrent.count
          : rootCurrent.total,
      count: rootCurrent.count,
      sampleCounts: denseSampleCounts(rootCurrent, current.bucketCount),
      bucketUnpricedCounts: denseBucketField(
        rootCurrent,
        current.bucketCount,
        "unpricedCount",
      ),
      bucketFutureCounts: denseBucketField(
        rootCurrent,
        current.bucketCount,
        "futureCount",
      ),
      compareValues: prevValues
        ? pairCompareValues(prevValues, current.bucketCount)
        : null,
      compareTotal: rootPrevious
        ? metric === "expense.spending_count"
          ? rootPrevious.count
          : rootPrevious.total
        : null,
      meta: {
        grossCents: rootCurrent.grossCents,
        creditsCents: rootCurrent.creditsCents,
        unpricedCount: rootCurrent.unpricedCount,
        ...suggestedMeta(rootCurrent, rootPrevious ? [rootPrevious] : []),
      },
    });
    return {
      dimensions,
      metric,
      entries,
      otherCountSpecs,
      compareOtherCountSpecs,
      emojiLookups,
    };
  }

  // Reserve 1 slot for the trailing grand-total rollup before expanding depth.
  let committedSeries = 1;
  let committedOtherLookups = 0;
  assertSeriesBudget(committedSeries);

  const emitOtherEntry = (opts: {
    parentPath: ExpensePivotPathSegment[];
    dim: ExpensePlotDimension;
    foldedNamed: readonly PivotNodeFacts[];
    keptKeySet: ReadonlySet<string>;
    priorNonKeptChildren: readonly PivotNodeFacts[];
    currentOtherSparseValues: ReadonlyMap<number, number>;
    currentOtherTotal: number;
    previousOtherSparseValues: ReadonlyMap<number, number> | null;
    previousOtherTotal: number | null;
    hasCurrentOther: boolean;
    needsLookup: boolean;
    needsCompareLookup: boolean;
  }): void => {
    const {
      parentPath,
      dim,
      foldedNamed,
      keptKeySet,
      priorNonKeptChildren,
      currentOtherSparseValues,
      currentOtherTotal,
      previousOtherSparseValues,
      previousOtherTotal,
      hasCurrentOther,
      needsLookup,
      needsCompareLookup,
    } = opts;
    const foldedCount = foldedNamed.length;
    const otherLabel =
      foldedCount > 0
        ? `Other (${foldedCount})`
        : hasCurrentOther
          ? "Other"
          : "Other (prior only)";
    const otherPath: ExpensePivotPathSegment[] = [
      ...parentPath,
      { dimension: dim, key: OTHER_BUCKET, label: otherLabel },
    ];
    const otherId = encodeInternalPathKey(otherPath);
    if (needsLookup) {
      otherCountSpecs.push({
        otherId,
        prefix: parentPath,
        dimension: dim,
        excludedKeys: [...keptKeySet],
      });
    }
    if (needsCompareLookup) {
      compareOtherCountSpecs.push({
        otherId,
        prefix: parentPath,
        dimension: dim,
        excludedKeys: [...keptKeySet],
      });
    }

    const singleFolded = foldedCount === 1 ? foldedNamed[0]! : null;
    const combinedGross = foldedNamed.reduce((sum, n) => sum + n.grossCents, 0);
    const combinedCredits = foldedNamed.reduce(
      (sum, n) => sum + n.creditsCents,
      0,
    );
    const combinedUnpriced = singleFolded ? singleFolded.unpricedCount : 0;
    const combinedBucketUnpriced = sumSparseBucketField(
      foldedNamed,
      current.bucketCount,
      "unpricedCount",
    );
    const combinedBucketFuture = sumSparseBucketField(
      foldedNamed,
      current.bucketCount,
      "futureCount",
    );
    const rawOtherValues = denseFromSparseMap(
      currentOtherSparseValues,
      current.bucketCount,
    );
    const currentOtherValues =
      metric === "expense.spending_cumulative"
        ? cumulativeValues(rawOtherValues)
        : rawOtherValues;
    const rawPreviousOtherValues =
      previousOtherSparseValues && previous
        ? denseFromSparseMap(previousOtherSparseValues, previous.bucketCount)
        : null;
    const previousOtherValues =
      rawPreviousOtherValues && metric === "expense.spending_cumulative"
        ? cumulativeValues(rawPreviousOtherValues)
        : rawPreviousOtherValues;

    entries.push({
      kind: "leaf",
      role: "other",
      path: otherPath,
      values: currentOtherValues,
      total: currentOtherTotal,
      count: foldedCount === 0 ? 0 : singleFolded ? singleFolded.count : null,
      sampleCounts:
        foldedCount === 0
          ? zeroArray(current.bucketCount)
          : singleFolded
            ? denseSampleCounts(singleFolded, current.bucketCount)
            : null,
      bucketUnpricedCounts: combinedBucketUnpriced,
      bucketFutureCounts: combinedBucketFuture,
      compareValues: previousOtherValues
        ? pairCompareValues(previousOtherValues, current.bucketCount)
        : null,
      compareTotal: previousOtherTotal,
      meta: {
        grossCents: combinedGross,
        creditsCents: combinedCredits,
        unpricedCount: combinedUnpriced,
        ...suggestedMeta(
          {
            path: otherPath,
            suggestedCents: foldedNamed.reduce<number | undefined>(
              (sum, { suggestedCents }) =>
                suggestedCents === undefined
                  ? sum
                  : (sum ?? 0) + suggestedCents,
              undefined,
            ),
          },
          priorNonKeptChildren,
        ),
      },
      otherId,
    });
  };

  const planLevel = (
    parentPath: ExpensePivotPathSegment[],
    depth: number,
  ): void => {
    const dim = dimensions[depth]!;
    const parentId = encodeInternalPathKey(parentPath);
    const currentParent = current.nodes.get(parentId) ?? emptyNode(parentPath);
    const previousParent = previous
      ? (previous.nodes.get(parentId) ?? emptyNode(parentPath))
      : null;

    const childIds = new Set<string>([
      ...(current.childrenByParent.get(parentId) ?? []),
      ...(previous?.childrenByParent.get(parentId) ?? []),
    ]);

    const currentChildren: PivotNodeFacts[] = [];
    const previousChildrenByKey = new Map<string, PivotNodeFacts>();

    for (const childId of childIds) {
      const cNode = current.nodes.get(childId);
      const pNode = previous?.nodes.get(childId);
      if (pNode) {
        previousChildrenByKey.set(pNode.path[depth]!.key, pNode);
      }
      if (cNode) {
        currentChildren.push(cNode);
      } else if (pNode && isReservedExpenseKey(pNode.path[depth]!.key)) {
        // Preserve prior-only reserved buckets (matching foldBucketedFacts).
        currentChildren.push(emptyNode(pNode.path));
      }
    }

    const named = currentChildren
      .filter((node) => {
        const key = node.path[depth]!.key;
        return !isReservedExpenseKey(key) && hasMetricActivity(node);
      })
      .sort(
        (a, b) =>
          Math.abs(b.total) - Math.abs(a.total) ||
          b.grossCents + b.creditsCents - (a.grossCents + a.creditsCents) ||
          b.count - a.count ||
          a.path[depth]!.key.localeCompare(b.path[depth]!.key),
      );

    const directParents = currentChildren.filter(
      (node) => node.path[depth]!.key === DIRECT_PARENT_BUCKET,
    );
    const unresolved = currentChildren
      .filter((node) => isUnresolvedExpenseKey(node.path[depth]!.key))
      .sort((a, b) => a.path[depth]!.key.localeCompare(b.path[depth]!.key));

    const keptNamed = named.slice(0, topN);
    const foldedNamed = named.slice(topN);
    const keptMain = [...keptNamed, ...directParents];
    const keptAll = [...keptMain, ...unresolved];
    const keptKeySet = new Set(keptAll.map((node) => node.path[depth]!.key));

    const keptPreviousNodes = previous
      ? keptAll
          .map((node) => previousChildrenByKey.get(node.path[depth]!.key))
          .filter((n): n is PivotNodeFacts => n !== undefined)
      : [];

    const priorNonKeptChildren = previous
      ? [...previousChildrenByKey.entries()]
          .filter(
            ([key, node]) => !keptKeySet.has(key) && hasMetricActivity(node),
          )
          .map(([, node]) => node)
      : [];

    // Compute exact Other complement sparsely before checking series budget.
    const currentOtherSparseValues =
      metric === "expense.spending_count"
        ? foldedNamed.length === 1
          ? new Map(
              [...foldedNamed[0]!.buckets.entries()]
                .filter(([, fact]) => fact.value !== 0)
                .map(([idx, fact]) => [idx, fact.value]),
            )
          : new Map<number, number>()
        : subtractSparseBuckets(currentParent.buckets, keptAll);

    const currentOtherTotal =
      metric === "expense.spending_count"
        ? foldedNamed.length === 1
          ? foldedNamed[0]!.total
          : 0
        : currentParent.total -
          keptAll.reduce((sum, node) => sum + node.total, 0);

    const prevOther = computePreviousOther({
      metric,
      previousParent,
      keptPreviousNodes,
      priorNonKeptChildren,
      keptKeyCount: keptKeySet.size,
    });
    const previousOtherSparseValues = prevOther.sparseValues;
    const previousOtherTotal = prevOther.total;
    const needsCompareLookup = prevOther.needsCompareLookup;

    const foldedCount = foldedNamed.length;
    const hasCurrentOther =
      currentOtherTotal !== 0 ||
      currentOtherSparseValues.size > 0 ||
      foldedCount > 0;
    const hasPreviousOther =
      priorNonKeptChildren.length > 0 ||
      (previousOtherSparseValues !== null &&
        ((previousOtherTotal ?? 0) !== 0 ||
          previousOtherSparseValues.size > 0));
    const hasOther = hasCurrentOther || hasPreviousOther;

    const needsLookup = hasOther && foldedCount >= 2;
    const levelSeriesCount =
      keptMain.length + (hasOther ? 1 : 0) + unresolved.length;
    const levelOtherLookupCount =
      (needsLookup ? 1 : 0) + (hasOther && needsCompareLookup ? 1 : 0);

    committedSeries += levelSeriesCount;
    assertSeriesBudget(committedSeries);
    if (levelOtherLookupCount > 0) {
      committedOtherLookups += levelOtherLookupCount;
      assertOtherLookupBudget(committedOtherLookups);
    }

    const isLeafLevel = depth === dimensions.length - 1;

    const emitNode = (node: PivotNodeFacts, isUnresolved: boolean) => {
      const seg = node.path[depth]!;
      registerEmoji(seg);
      const priorNode = previousChildrenByKey.get(seg.key);
      const rawPriorValues = previous
        ? priorNode
          ? denseValues(priorNode, previous.bucketCount)
          : zeroArray(previous.bucketCount)
        : null;
      const priorValues =
        rawPriorValues && metric === "expense.spending_cumulative"
          ? cumulativeValues(rawPriorValues)
          : rawPriorValues;
      const priorTotal = previous ? (priorNode?.total ?? 0) : null;
      const rawNodeValues = denseValues(node, current.bucketCount);
      const nodeValues =
        metric === "expense.spending_cumulative"
          ? cumulativeValues(rawNodeValues)
          : rawNodeValues;
      const nodeSampleCounts = denseSampleCounts(node, current.bucketCount);
      const nodeUnpricedCounts = denseBucketField(
        node,
        current.bucketCount,
        "unpricedCount",
      );
      const nodeFutureCounts = denseBucketField(
        node,
        current.bucketCount,
        "futureCount",
      );

      if (isLeafLevel) {
        entries.push({
          kind: "leaf",
          role: isUnresolved ? "unresolved" : "named",
          path: node.path,
          values: nodeValues,
          total: node.total,
          count: node.count,
          sampleCounts: nodeSampleCounts,
          bucketUnpricedCounts: nodeUnpricedCounts,
          bucketFutureCounts: nodeFutureCounts,
          compareValues: priorValues
            ? pairCompareValues(priorValues, current.bucketCount)
            : null,
          compareTotal: priorTotal,
          meta: {
            grossCents: node.grossCents,
            creditsCents: node.creditsCents,
            unpricedCount: node.unpricedCount,
            ...suggestedMeta(node, priorNode ? [priorNode] : []),
          },
        });
      } else {
        // Emit prefix rollup with its own exact distinct count & totals, then its children.
        entries.push({
          kind: "prefix_rollup",
          role: "rollup",
          path: node.path,
          values: nodeValues,
          total: node.total,
          count: node.count,
          sampleCounts: nodeSampleCounts,
          bucketUnpricedCounts: nodeUnpricedCounts,
          bucketFutureCounts: nodeFutureCounts,
          compareValues: priorValues
            ? pairCompareValues(priorValues, current.bucketCount)
            : null,
          compareTotal: priorTotal,
          meta: {
            grossCents: node.grossCents,
            creditsCents: node.creditsCents,
            unpricedCount: node.unpricedCount,
            ...suggestedMeta(node, priorNode ? [priorNode] : []),
          },
        });
        planLevel(node.path, depth + 1);
      }
    };

    for (const node of keptMain) {
      emitNode(node, false);
    }

    if (hasOther) {
      emitOtherEntry({
        parentPath,
        dim,
        foldedNamed,
        keptKeySet,
        priorNonKeptChildren,
        currentOtherSparseValues,
        currentOtherTotal,
        previousOtherSparseValues,
        previousOtherTotal,
        hasCurrentOther,
        needsLookup,
        needsCompareLookup,
      });
    }

    for (const node of unresolved) {
      emitNode(node, true);
    }
  };

  planLevel([], 0);

  // Grand total rollup at the end.
  const rawRootValues = denseValues(rootCurrent, current.bucketCount);
  const rootValues =
    metric === "expense.spending_cumulative"
      ? cumulativeValues(rawRootValues)
      : rawRootValues;
  const rawRootPriorValues =
    rootPrevious && previous
      ? denseValues(rootPrevious, previous.bucketCount)
      : null;
  const rootPriorValues =
    rawRootPriorValues && metric === "expense.spending_cumulative"
      ? cumulativeValues(rawRootPriorValues)
      : rawRootPriorValues;
  entries.push({
    kind: "grand_total",
    role: "rollup",
    path: null,
    values: rootValues,
    total:
      metric === "expense.spending_count"
        ? rootCurrent.count
        : rootCurrent.total,
    count: rootCurrent.count,
    sampleCounts: denseSampleCounts(rootCurrent, current.bucketCount),
    bucketUnpricedCounts: denseBucketField(
      rootCurrent,
      current.bucketCount,
      "unpricedCount",
    ),
    bucketFutureCounts: denseBucketField(
      rootCurrent,
      current.bucketCount,
      "futureCount",
    ),
    compareValues: rootPriorValues
      ? pairCompareValues(rootPriorValues, current.bucketCount)
      : null,
    compareTotal: rootPrevious
      ? metric === "expense.spending_count"
        ? rootPrevious.count
        : rootPrevious.total
      : null,
    meta: {
      grossCents: rootCurrent.grossCents,
      creditsCents: rootCurrent.creditsCents,
      unpricedCount: rootCurrent.unpricedCount,
      ...suggestedMeta(rootCurrent, rootPrevious ? [rootPrevious] : []),
    },
  });

  return {
    dimensions,
    metric,
    entries,
    otherCountSpecs,
    compareOtherCountSpecs,
    emojiLookups,
  };
}

/**
 * Normalize request filters for `buildExpenseDrillTarget` using the resolved
 * hierarchical category scope so drills never widen a narrowed child back to
 * its parent or emit a target for a disjoint (empty) intersection.
 */
export function resolveDrillFiltersForCategoryScope(
  filters: PlotSourceContext["request"]["filters"],
  resolvedCategoryScope?: ResolvedExpenseCategoryScope,
): PlotSourceContext["request"]["filters"] | null {
  if (resolvedCategoryScope?.kind === "empty") {
    return null;
  }
  if (resolvedCategoryScope?.kind === "category") {
    if (resolvedCategoryScope.narrowedFromParent) {
      return {
        ...filters,
        spendingCategoryParent: undefined,
        spendingCategory: resolvedCategoryScope.shortcode,
      };
    }
    if (filters?.spendingCategoryParent) {
      return {
        ...filters,
        spendingCategoryParent: resolvedCategoryScope.shortcode,
        spendingCategory: undefined,
      };
    }
    return filters;
  }
  if (
    !resolvedCategoryScope &&
    filters?.spendingCategoryParent &&
    filters?.spendingCategory &&
    filters.spendingCategory !== filters.spendingCategoryParent
  ) {
    return {
      ...filters,
      spendingCategoryParent: undefined,
      spendingCategory: filters.spendingCategory,
    };
  }
  return filters;
}

export function materializeExpensePivotSeries(params: {
  plan: PlannedExpensePivot;
  ctx: PlotSourceContext;
  otherCounts?: ExpenseOtherCountLookup;
  compareOtherCounts?: ExpenseOtherCountLookup;
  emojis?: ReadonlyMap<string, string | null>;
  today?: string;
  resolvedCategoryScope?: ResolvedExpenseCategoryScope;
}): PlotSeriesOut[] {
  const {
    plan,
    ctx,
    otherCounts,
    compareOtherCounts,
    emojis,
    today = householdLocalDate(),
    resolvedCategoryScope,
  } = params;
  const drillFilters = resolveDrillFiltersForCategoryScope(
    ctx.request.filters,
    resolvedCategoryScope,
  );
  const { dimensions, metric } = plan;
  const semanticTone: PlotSeriesOut["semanticTone"] =
    metric === "expense.spending_credits" ? "positive" : null;
  const effectiveDateFrom = ctx.dateFrom || ctx.spine.effectiveDateFrom;
  const effectiveDateTo = ctx.dateTo || ctx.spine.effectiveDateTo;

  const qualityForEntry = (
    entry: PlannedPivotEntry,
  ): NonNullable<PlotSeriesOut["meta"]>["quality"] => {
    const raw = ctx.spine.buckets.map((bucket, i) => {
      const hasFutureCommitment = (entry.bucketFutureCounts[i] ?? 0) > 0;
      if (bucket.start > today || hasFutureCommitment) {
        return "projected" as const;
      }
      const isClamped =
        bucket.start < effectiveDateFrom || bucket.end > effectiveDateTo;
      const hasUnpriced = (entry.bucketUnpricedCounts[i] ?? 0) > 0;
      if (bucket.isPartial || isClamped || hasUnpriced) {
        return "partial" as const;
      }
      return "observed" as const;
    });
    if (metric !== "expense.spending_cumulative") return raw;
    let worst: "observed" | "partial" | "projected" = "observed";
    return raw.map((q) => {
      if (q === "projected" || worst === "projected") {
        worst = "projected";
      } else if (q === "partial" || worst === "partial") {
        worst = "partial";
      }
      return worst;
    });
  };

  // Resolve any deferred Other distinct counts before calculating denominators.
  const resolvedEntries = plan.entries.map((entry) => {
    if (!entry.otherId) return entry;
    const lookedUp = otherCounts?.get(entry.otherId);
    const compareLookedUp = compareOtherCounts?.get(entry.otherId);
    let next = entry;
    if (lookedUp) {
      next = {
        ...next,
        count: lookedUp.totalCount,
        sampleCounts: lookedUp.bucketCounts,
        bucketUnpricedCounts:
          lookedUp.bucketUnpricedCounts ?? next.bucketUnpricedCounts,
        bucketFutureCounts:
          lookedUp.bucketFutureCounts ?? next.bucketFutureCounts,
        values:
          metric === "expense.spending_count"
            ? lookedUp.bucketCounts
            : next.values,
        total:
          metric === "expense.spending_count"
            ? lookedUp.totalCount
            : next.total,
        meta: {
          ...next.meta,
          grossCents: lookedUp.grossCents,
          creditsCents: lookedUp.creditsCents,
          unpricedCount: lookedUp.unpricedCount,
        },
      };
    }
    if (compareLookedUp && metric === "expense.spending_count") {
      next = {
        ...next,
        compareValues: pairCompareValues(
          compareLookedUp.bucketCounts,
          ctx.spine.buckets.length,
        ),
        compareTotal: compareLookedUp.totalCount,
      };
    }
    return next;
  });

  if (dimensions.length === 0) {
    const root = resolvedEntries[0]!;
    return [
      plotSeries(ctx, {
        values: root.values,
        compareValues: root.compareValues,
        total: root.total,
        compareTotal: root.compareTotal,
        count: root.count,
        drill:
          drillFilters === null
            ? null
            : buildExpenseDrillTarget({
                metric,
                filters: drillFilters,
                dimensions,
              }),
        semanticTone,
        meta: {
          ...root.meta,
          ...(root.sampleCounts ? { sampleCounts: root.sampleCounts } : {}),
          quality: qualityForEntry(root),
        },
      }),
    ];
  }

  const positiveShareDenominatorCents = resolvedEntries
    .filter((entry) => entry.kind === "leaf")
    .reduce((sum, entry) => sum + Math.max(0, entry.total), 0);

  let namedRank = 0;
  const output: PlotSeriesOut[] = [];

  for (const entry of resolvedEntries) {
    if (entry.kind === "grand_total") {
      if (!ctx.descriptor.additive) continue;
      output.push(
        plotSeries(ctx, {
          id: `${ctx.requestId}:${ROLLUP_BUCKET}`,
          role: "rollup",
          rank: 0,
          breakdownKey: ROLLUP_BUCKET,
          breakdownLabel: "Total",
          values: entry.values,
          compareValues: entry.compareValues,
          total: entry.total,
          compareTotal: entry.compareTotal,
          count: entry.count,
          drill:
            drillFilters === null
              ? null
              : buildExpenseDrillTarget({
                  metric,
                  filters: drillFilters,
                  dimensions,
                }),
          semanticTone,
          meta: {
            ...entry.meta,
            ...(entry.sampleCounts ? { sampleCounts: entry.sampleCounts } : {}),
            quality: qualityForEntry(entry),
            positiveShareDenominatorCents,
          },
        }),
      );
      continue;
    }

    const path = entry.path!;
    const breakdownKey = encodeWireBreakdownKey(dimensions, path);
    const breakdownLabel = path.map((segment) => segment.label).join(" · ");
    const id =
      entry.kind === "prefix_rollup"
        ? `${ctx.requestId}:rollup:${breakdownKey}`
        : `${ctx.requestId}:${breakdownKey}`;

    let emoji: string | null = null;
    if (emojis) {
      for (let i = path.length - 1; i >= 0; i--) {
        const seg = path[i]!;
        const found = emojis.get(`${seg.dimension}:${seg.key}`);
        if (found) {
          emoji = found;
          break;
        }
      }
    }

    output.push(
      plotSeries(ctx, {
        id,
        path: path.map(({ dimension, key, label }) => ({
          dimension,
          key,
          label,
        })),
        role: entry.role,
        rank: entry.role === "named" ? namedRank++ : 0,
        label: breakdownLabel,
        breakdownKey,
        breakdownLabel,
        emoji,
        values: entry.values,
        compareValues: entry.compareValues,
        total: entry.total,
        compareTotal: entry.compareTotal,
        count: entry.count,
        drill:
          drillFilters === null
            ? null
            : buildExpenseDrillTarget({
                metric,
                filters: drillFilters,
                dimensions,
                path,
              }),
        semanticTone,
        meta: {
          ...entry.meta,
          ...(entry.sampleCounts ? { sampleCounts: entry.sampleCounts } : {}),
          quality: qualityForEntry(entry),
          positiveShareDenominatorCents,
        },
      }),
    );
  }

  return output;
}
