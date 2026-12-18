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
import { pairCompareValues, type TimeSpine } from "./spine";
import { plotSeries, sumNumbers, type PlotSourceContext } from "./types";

export const MAX_EXPENSE_PIVOT_CELLS = 100_000;
export const MAX_EXPENSE_PIVOT_OTHER_LOOKUPS = 50;
export const EXACT_PIVOT_TOP_N = 10_000;

export interface ExpensePivotBounds {
  readonly maxCells?: number;
  readonly maxOtherLookups?: number;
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

interface PivotNodeFacts {
  depth: number;
  path: ExpensePivotPathSegment[];
  values: number[];
  sampleCounts: number[];
  bucketUnpricedCounts: number[];
  bucketFutureCounts: number[];
  total: number;
  count: number;
  grossCents: number;
  creditsCents: number;
  unpricedCount: number;
  hasOverallRow: boolean;
}

interface PeriodPivotStore {
  bucketCount: number;
  nodes: Map<string, PivotNodeFacts>;
  childrenByParent: Map<string, Set<string>>;
}

export interface PlannedPivotEntry {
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
  };
  otherId?: string;
  /** True when this Other node folds >= 2 groups and needs exact SQL count lookup. */
  needsOtherCountLookup?: boolean;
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

export function metricValueForExpenseRow(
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

export function metricCountForExpenseRow(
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

export function formatExpenseDimensionLabel(
  dimension: ExpensePlotDimension,
  key: string,
  rawLabel: string | null | undefined,
): string {
  if (dimension === "costType" && Object.hasOwn(COST_TYPE_LABELS, key)) {
    return COST_TYPE_LABELS[key as CostType];
  }
  return rawLabel ?? key;
}

export function encodeInternalPathKey(
  path: readonly Pick<ExpensePivotPathSegment, "dimension" | "key">[],
): string {
  return path.map((segment) => `${segment.dimension}=${segment.key}`).join("|");
}

export function encodeWireBreakdownKey(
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

function hasNonZero(values: readonly number[], total: number): boolean {
  return total !== 0 || values.some((v) => v !== 0);
}

function hasMetricActivity(node: PivotNodeFacts): boolean {
  return (
    hasNonZero(node.values, node.total) ||
    node.count > 0 ||
    node.sampleCounts.some((c) => c > 0)
  );
}

function cumulativeValues(values: readonly number[]): number[] {
  let running = 0;
  return values.map((v) => {
    running += v;
    return running;
  });
}

function emptyNode(
  path: ExpensePivotPathSegment[],
  bucketCount: number,
): PivotNodeFacts {
  return {
    depth: path.length,
    path,
    values: zeroArray(bucketCount),
    sampleCounts: zeroArray(bucketCount),
    bucketUnpricedCounts: zeroArray(bucketCount),
    bucketFutureCounts: zeroArray(bucketCount),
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
): PeriodPivotStore {
  const bucketCount = spine.buckets.length;
  const nodes = new Map<string, PivotNodeFacts>();
  const childrenByParent = new Map<string, Set<string>>();

  const ensureNode = (path: ExpensePivotPathSegment[]): PivotNodeFacts => {
    const id = encodeInternalPathKey(path);
    let node = nodes.get(id);
    if (!node) {
      node = emptyNode(path, bucketCount);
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
      node.hasOverallRow = true;
    } else {
      const idx = spine.indexByKey.get(row.bucketKey);
      if (idx === undefined) continue;
      node.values[idx]! += val;
      // Per-bucket rows are already grouped by canonical bucket key in SQL.
      node.sampleCounts[idx] = cnt;
      node.bucketUnpricedCounts[idx] = row.unpricedCount;
      node.bucketFutureCounts[idx] = row.futureCount ?? 0;
    }
  }

  for (const node of nodes.values()) {
    if (!node.hasOverallRow) {
      node.total = sumNumbers(node.values);
      // Never synthesize whole-window distinct count from buckets unless there is at most 1 non-zero bucket.
      const nonZeroBuckets = node.sampleCounts.filter((c) => c > 0);
      if (nonZeroBuckets.length <= 1) {
        node.count = nonZeroBuckets[0] ?? 0;
      }
    }
  }

  return { bucketCount, nodes, childrenByParent };
}

function subtractValues(
  parentValues: readonly number[],
  keptNodes: readonly PivotNodeFacts[],
): number[] {
  return parentValues.map(
    (parentVal, idx) =>
      parentVal - keptNodes.reduce((sum, child) => sum + child.values[idx]!, 0),
  );
}

function sumBucketField(
  nodes: readonly PivotNodeFacts[],
  bucketCount: number,
  field: "bucketUnpricedCounts" | "bucketFutureCounts",
): number[] {
  if (nodes.length === 0) return zeroArray(bucketCount);
  if (nodes.length === 1) return nodes[0]![field];
  return zeroArray(bucketCount).map((_, i) =>
    nodes.reduce((sum, n) => sum + (n[field][i] ?? 0), 0),
  );
}

function computePreviousOther(params: {
  metric: ExpensePlotMetricId;
  previousParent: PivotNodeFacts | null;
  previousBucketCount: number;
  keptPreviousNodes: readonly PivotNodeFacts[];
  priorNonKeptChildren: readonly PivotNodeFacts[];
  keptKeyCount: number;
}): {
  values: number[] | null;
  total: number | null;
  needsCompareLookup: boolean;
} {
  const {
    metric,
    previousParent,
    previousBucketCount,
    keptPreviousNodes,
    priorNonKeptChildren,
    keptKeyCount,
  } = params;
  if (!previousParent) {
    return { values: null, total: null, needsCompareLookup: false };
  }
  if (metric !== "expense.spending_count") {
    return {
      values: subtractValues(previousParent.values, keptPreviousNodes),
      total:
        previousParent.total -
        keptPreviousNodes.reduce((sum, node) => sum + node.total, 0),
      needsCompareLookup: false,
    };
  }
  if (priorNonKeptChildren.length === 0) {
    return {
      values: zeroArray(previousBucketCount),
      total: 0,
      needsCompareLookup: false,
    };
  }
  if (priorNonKeptChildren.length === 1) {
    return {
      values: [...priorNonKeptChildren[0]!.values],
      total: priorNonKeptChildren[0]!.total,
      needsCompareLookup: false,
    };
  }
  if (keptKeyCount === 0) {
    return {
      values: [...previousParent.values],
      total: previousParent.total,
      needsCompareLookup: false,
    };
  }
  return { values: null, total: null, needsCompareLookup: true };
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

  const current = buildPeriodPivotStore(dimensions, metric, spine, currentRows);
  const previous =
    previousRows && compareSpine
      ? buildPeriodPivotStore(dimensions, metric, compareSpine, previousRows)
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
    const values =
      metric === "expense.spending_cumulative"
        ? cumulativeValues(rootCurrent.values)
        : rootCurrent.values;
    const prevValues = rootPrevious
      ? metric === "expense.spending_cumulative"
        ? cumulativeValues(rootPrevious.values)
        : rootPrevious.values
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
      sampleCounts: rootCurrent.sampleCounts,
      bucketUnpricedCounts: rootCurrent.bucketUnpricedCounts,
      bucketFutureCounts: rootCurrent.bucketFutureCounts,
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

  const planLevel = (
    parentPath: ExpensePivotPathSegment[],
    depth: number,
  ): void => {
    const dim = dimensions[depth]!;
    const parentId = encodeInternalPathKey(parentPath);
    const currentParent =
      current.nodes.get(parentId) ?? emptyNode(parentPath, current.bucketCount);
    const previousParent = previous
      ? (previous.nodes.get(parentId) ??
        emptyNode(parentPath, previous.bucketCount))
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
        currentChildren.push(emptyNode(pNode.path, current.bucketCount));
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

    // Compute exact Other complement for additive cents metrics.
    const currentOtherValues =
      metric === "expense.spending_count"
        ? foldedNamed.length === 1
          ? [...foldedNamed[0]!.values]
          : zeroArray(current.bucketCount)
        : subtractValues(currentParent.values, keptAll);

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
      previousBucketCount: previous?.bucketCount ?? 0,
      keptPreviousNodes,
      priorNonKeptChildren,
      keptKeyCount: keptKeySet.size,
    });
    const previousOtherValues = prevOther.values;
    const previousOtherTotal = prevOther.total;
    const needsCompareLookup = prevOther.needsCompareLookup;

    const foldedCount = foldedNamed.length;
    const hasCurrentOther =
      hasNonZero(currentOtherValues, currentOtherTotal) || foldedCount > 0;
    const hasPreviousOther =
      priorNonKeptChildren.length > 0 ||
      (previousOtherValues !== null &&
        hasNonZero(previousOtherValues, previousOtherTotal ?? 0));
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
      const priorValues = previous
        ? (priorNode?.values ?? zeroArray(previous.bucketCount))
        : null;
      const priorTotal = previous ? (priorNode?.total ?? 0) : null;

      if (isLeafLevel) {
        entries.push({
          kind: "leaf",
          role: isUnresolved ? "unresolved" : "named",
          path: node.path,
          values: node.values,
          total: node.total,
          count: node.count,
          sampleCounts: node.sampleCounts,
          bucketUnpricedCounts: node.bucketUnpricedCounts,
          bucketFutureCounts: node.bucketFutureCounts,
          compareValues: priorValues
            ? pairCompareValues(priorValues, current.bucketCount)
            : null,
          compareTotal: priorTotal,
          meta: {
            grossCents: node.grossCents,
            creditsCents: node.creditsCents,
            unpricedCount: node.unpricedCount,
          },
        });
      } else {
        // Emit prefix rollup with its own exact distinct count & totals, then its children.
        entries.push({
          kind: "prefix_rollup",
          role: "rollup",
          path: node.path,
          values: node.values,
          total: node.total,
          count: node.count,
          sampleCounts: node.sampleCounts,
          bucketUnpricedCounts: node.bucketUnpricedCounts,
          bucketFutureCounts: node.bucketFutureCounts,
          compareValues: priorValues
            ? pairCompareValues(priorValues, current.bucketCount)
            : null,
          compareTotal: priorTotal,
          meta: {
            grossCents: node.grossCents,
            creditsCents: node.creditsCents,
            unpricedCount: node.unpricedCount,
          },
        });
        planLevel(node.path, depth + 1);
      }
    };

    for (const node of keptMain) {
      emitNode(node, false);
    }

    if (hasOther) {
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
      const combinedGross = foldedNamed.reduce(
        (sum, n) => sum + n.grossCents,
        0,
      );
      const combinedCredits = foldedNamed.reduce(
        (sum, n) => sum + n.creditsCents,
        0,
      );
      const combinedUnpriced = singleFolded ? singleFolded.unpricedCount : 0;
      const combinedBucketUnpriced = sumBucketField(
        foldedNamed,
        current.bucketCount,
        "bucketUnpricedCounts",
      );
      const combinedBucketFuture = sumBucketField(
        foldedNamed,
        current.bucketCount,
        "bucketFutureCounts",
      );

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
              ? singleFolded.sampleCounts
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
        },
        otherId,
        needsOtherCountLookup: needsLookup,
      });
    }

    for (const node of unresolved) {
      emitNode(node, true);
    }
  };

  planLevel([], 0);

  // Grand total rollup at the end (matching foldSeries convention).
  const rootPriorValues = rootPrevious ? rootPrevious.values : null;
  entries.push({
    kind: "grand_total",
    role: "rollup",
    path: null,
    values: rootCurrent.values,
    total:
      metric === "expense.spending_count"
        ? rootCurrent.count
        : rootCurrent.total,
    count: rootCurrent.count,
    sampleCounts: rootCurrent.sampleCounts,
    bucketUnpricedCounts: rootCurrent.bucketUnpricedCounts,
    bucketFutureCounts: rootCurrent.bucketFutureCounts,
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

export function materializeExpensePivotSeries(params: {
  plan: PlannedExpensePivot;
  ctx: PlotSourceContext;
  otherCounts?: ExpenseOtherCountLookup;
  compareOtherCounts?: ExpenseOtherCountLookup;
  emojis?: ReadonlyMap<string, string | null>;
  today?: string;
}): PlotSeriesOut[] {
  const {
    plan,
    ctx,
    otherCounts,
    compareOtherCounts,
    emojis,
    today = householdLocalDate(),
  } = params;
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
        drill: buildExpenseDrillTarget({
          metric,
          filters: ctx.request.filters,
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
          drill: buildExpenseDrillTarget({
            metric,
            filters: ctx.request.filters,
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
        drill: buildExpenseDrillTarget({
          metric,
          filters: ctx.request.filters,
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
