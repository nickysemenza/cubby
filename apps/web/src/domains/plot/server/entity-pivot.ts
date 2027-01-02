import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type {
  PlotDrillTarget,
  PlotGranularity,
  PlotGroupBy,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { sumBy } from "es-toolkit";

import { constraintViolation } from "~/server/errors/app-error";
import type {
  GroupedQueryMarginSpec,
  GroupedQueryResult,
} from "~/server/generic/list/repo/grouped-query";

import { OTHER_BUCKET, ROLLUP_BUCKET } from "./fold";
import { bucketKeyForDate, pairCompareValues, type TimeSpine } from "./spine";
import { plotSeries, type PlotSourceContext } from "./types";

const DEFAULT_ENTITY_PIVOT_TOP_N = 7;
const MAX_ENTITY_PIVOT_SERIES = 200;
const MAX_ENTITY_PIVOT_CELLS = 10_000;
export const MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS = 50;

export interface EntityPivotDimension {
  readonly groupBy: PlotGroupBy;
  readonly field: string;
  readonly filterId: string;
}

export interface EntityPivotPathDrillSegment {
  readonly dimension: EntityPivotDimension;
  readonly key: string;
  /** Exact current-window keys folded into `Other` at this level. */
  readonly otherKeys?: readonly string[];
}

export type EntityPivotDrillBuilder = (
  segments: readonly EntityPivotPathDrillSegment[],
  nextDimension: EntityPivotDimension | undefined,
) => PlotDrillTarget | null;

interface EntityPivotRawNode {
  readonly prefixKeys: readonly string[];
  readonly key: string;
  readonly label: string;
  /** Records behind `total`; the same number when the measure counts them. */
  count: number;
  total: number;
  readonly values: number[];
  overlapping: boolean;
}

export interface EntityPivotPeriodSnapshot {
  readonly count: number;
  readonly total: number;
  readonly bucketTotals: number[];
  readonly nodes: ReadonlyMap<string, EntityPivotRawNode>;
  readonly childrenByParent: ReadonlyMap<string, readonly string[]>;
}

interface EntityPivotBounds {
  readonly maxSeries?: number;
  readonly maxCells?: number;
}

const ROOT_PARENT_KEY = "[]";

function prefixId(keys: readonly string[]): string {
  return JSON.stringify(keys);
}

function zeros(length: number): number[] {
  return Array<number>(length).fill(0);
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Compute the exact non-prefix margins needed for a categorical + independent
 * time grouped query: `[time]` for the rollup and `[...prefix, time]` for
 * every non-leaf categorical prefix.
 */
export function requestedEntityPivotMargins(
  dimensions: readonly EntityPivotDimension[],
  dateField: string,
): GroupedQueryMarginSpec[] {
  if (dimensions.length === 0) return [];
  const margins: GroupedQueryMarginSpec[] = [[dateField]];
  for (let depth = 1; depth < dimensions.length; depth++) {
    margins.push([
      ...dimensions.slice(0, depth).map(({ field }) => field),
      dateField,
    ]);
  }
  return margins;
}

type MeasuredRow = Pick<GroupedQueryResult, "count"> &
  Partial<Pick<GroupedQueryResult, "metrics">>;

type PivotIndexContext = {
  depth: number;
  dateField: string;
  categoricalFields: readonly string[];
  queryDimensionKeys: readonly string[];
  timePosition: number;
  timeIsLast: boolean;
  bucketTotals: number[];
  nodes: Map<string, EntityPivotRawNode>;
  indexForDay: (day: string) => number | undefined;
  measured: (row: MeasuredRow) => number;
  registerNode: (
    catPath: readonly string[],
    label: string,
    overlapping: boolean,
    count: number,
    total: number,
  ) => EntityPivotRawNode;
};

function indexNonLastTimeSummary(
  summary: GroupedQueryResult["groups"][number],
  ctx: PivotIndexContext,
): void {
  const { timePosition, queryDimensionKeys, categoricalFields } = ctx;
  const day = summary.path[timePosition];
  const bucketIndex = day ? ctx.indexForDay(day) : undefined;
  if (summary.path.length === timePosition + 1) {
    if (timePosition <= 0 || bucketIndex === undefined) return;
    const catKeys = queryDimensionKeys.slice(0, timePosition);
    if (!arraysEqual(catKeys, categoricalFields.slice(0, timePosition))) return;
    const node = ctx.nodes.get(prefixId(summary.path.slice(0, timePosition)));
    if (node) node.values[bucketIndex] = ctx.measured(summary);
    return;
  }
  if (summary.path.length <= timePosition + 1) return;

  const catKeys = queryDimensionKeys
    .slice(0, summary.path.length)
    .filter((_, index) => index !== timePosition);
  if (!arraysEqual(catKeys, categoricalFields.slice(0, catKeys.length))) return;
  const catPath = summary.path.filter((_, index) => index !== timePosition);
  const node = ctx.registerNode(
    catPath,
    summary.label,
    summary.overlapping,
    0,
    0,
  );
  const value = ctx.measured(summary);
  node.count += summary.count;
  node.total += value;
  node.overlapping = node.overlapping || summary.overlapping;
  if (bucketIndex !== undefined) {
    node.values[bucketIndex] = (node.values[bucketIndex] ?? 0) + value;
  }
}

function indexGroupedQuerySummaries(
  groups: GroupedQueryResult["groups"],
  ctx: PivotIndexContext,
): void {
  for (const summary of groups) {
    const isPrefix =
      summary.path.length <= ctx.depth &&
      (ctx.timePosition === -1 || summary.path.length <= ctx.timePosition);
    if (isPrefix) {
      const prefixMatches = arraysEqual(
        ctx.queryDimensionKeys.slice(0, summary.path.length),
        ctx.categoricalFields.slice(0, summary.path.length),
      );
      if (prefixMatches) {
        ctx.registerNode(
          summary.path,
          summary.label,
          summary.overlapping,
          summary.count,
          ctx.measured(summary),
        );
      }
      continue;
    }
    if (!ctx.timeIsLast && ctx.timePosition !== -1) {
      indexNonLastTimeSummary(summary, ctx);
    }
  }
}

function populateLastTimeLeafBuckets(
  groups: GroupedQueryResult["groups"],
  ctx: PivotIndexContext,
): void {
  if (!ctx.timeIsLast || ctx.timePosition === -1) return;
  for (const summary of groups) {
    if (summary.path.length !== ctx.queryDimensionKeys.length) continue;
    const day = summary.path[ctx.timePosition];
    if (!day) continue;
    const bucketIndex = ctx.indexForDay(day);
    if (bucketIndex === undefined) continue;
    const catPath = summary.path.filter(
      (_, index) => index !== ctx.timePosition,
    );
    const node = ctx.nodes.get(prefixId(catPath));
    if (node) node.values[bucketIndex] = ctx.measured(summary);
  }
}

function populatePivotMarginBuckets(
  margins: GroupedQueryResult["margins"],
  ctx: PivotIndexContext,
): void {
  for (const margin of margins) {
    const keys =
      margin.dimensionKeys ??
      margin.dimensions.map((index) => ctx.queryDimensionKeys[index] ?? "");
    const marginTimePos = keys.indexOf(ctx.dateField);
    if (marginTimePos === -1) {
      if (arraysEqual(keys, ctx.categoricalFields.slice(0, keys.length))) {
        const node = ctx.nodes.get(prefixId(margin.path));
        if (node) {
          node.count = margin.count;
          node.total = ctx.measured(margin);
        }
      }
      continue;
    }
    const day = margin.path[marginTimePos];
    if (!day) continue;
    const bucketIndex = ctx.indexForDay(day);
    if (bucketIndex === undefined) continue;
    if (keys.length === 1) {
      ctx.bucketTotals[bucketIndex] = ctx.measured(margin);
      continue;
    }
    const catKeys = keys.filter((_, index) => index !== marginTimePos);
    const catPath = margin.path.filter((_, index) => index !== marginTimePos);
    if (!arraysEqual(catKeys, ctx.categoricalFields.slice(0, catKeys.length)))
      continue;
    const node = ctx.nodes.get(prefixId(catPath));
    if (node) node.values[bucketIndex] = ctx.measured(margin);
  }
}

/**
 * Index a single period's `readGroupedQuery` result into server-computed
 * prefix totals and time-bucketed values using explicit dimension keys.
 */
export function indexGroupedQueryPeriod(input: {
  result: GroupedQueryResult;
  spine: TimeSpine;
  granularity: PlotGranularity;
  dimensions: readonly EntityPivotDimension[];
  dateField: string;
  /** Dimension keys in the exact order passed to `readGroupedQuery`. */
  queryDimensionKeys: readonly string[];
  /** The summed metric's key; null counts the records. */
  sumKey?: string | null;
}): EntityPivotPeriodSnapshot {
  const {
    result,
    spine,
    granularity,
    dimensions,
    dateField,
    queryDimensionKeys,
    sumKey = null,
  } = input;
  const measured = (row: MeasuredRow) =>
    sumKey === null ? row.count : (row.metrics?.[sumKey]?.sum ?? 0);
  const bucketCount = spine.buckets.length;
  const bucketTotals = zeros(bucketCount);
  const indexForDay = (day: string) =>
    spine.indexByKey.get(bucketKeyForDate(day, granularity));

  const categoricalFields = dimensions.map(({ field }) => field);
  const depth = dimensions.length;

  if (depth === 0) {
    for (const row of result.groups) {
      const [day] = row.path;
      if (!day) continue;
      const index = indexForDay(day);
      if (index !== undefined) bucketTotals[index] = measured(row);
    }
    return {
      count: result.count,
      total: measured(result),
      bucketTotals,
      nodes: new Map(),
      childrenByParent: new Map(),
    };
  }

  const nodes = new Map<string, EntityPivotRawNode>();
  const childrenByParent = new Map<string, string[]>();
  const timePosition = queryDimensionKeys.indexOf(dateField);

  const registerNode = (
    catPath: readonly string[],
    label: string,
    overlapping: boolean,
    count: number,
    total: number,
  ): EntityPivotRawNode => {
    const id = prefixId(catPath);
    let node = nodes.get(id);
    if (!node) {
      const parentKey = prefixId(catPath.slice(0, -1));
      node = {
        prefixKeys: catPath,
        key: catPath.at(-1)!,
        label,
        count,
        total,
        values: zeros(bucketCount),
        overlapping,
      };
      nodes.set(id, node);
      let children = childrenByParent.get(parentKey);
      if (!children) {
        children = [];
        childrenByParent.set(parentKey, children);
      }
      children.push(id);
    }
    return node;
  };

  const ctx: PivotIndexContext = {
    depth,
    dateField,
    categoricalFields,
    queryDimensionKeys,
    timePosition,
    timeIsLast: timePosition === queryDimensionKeys.length - 1,
    bucketTotals,
    nodes,
    indexForDay,
    measured,
    registerNode,
  };

  indexGroupedQuerySummaries(result.groups, ctx);
  populateLastTimeLeafBuckets(result.groups, ctx);
  populatePivotMarginBuckets(result.margins, ctx);

  return {
    count: result.count,
    total: measured(result),
    bucketTotals,
    nodes,
    childrenByParent,
  };
}

interface ParentFrame {
  readonly parentKey: string;
  readonly pathSegments: readonly NonNullable<PlotSeriesOut["path"]>[number][];
  readonly drillSegments: readonly EntityPivotPathDrillSegment[];
  readonly currentValues: readonly number[];
  readonly currentCount: number;
  readonly currentTotal: number;
  readonly previousValues: readonly number[] | null;
  readonly previousTotal: number | null;
  readonly parentOverlapping: boolean;
}

interface CandidateRow {
  readonly key: string;
  readonly label: string;
  readonly role: "named" | "other" | "unresolved";
  readonly values: number[];
  readonly total: number;
  readonly count: number | null;
  readonly previousValues: number[] | null;
  readonly previousTotal: number | null;
  readonly overlapping: boolean;
  readonly otherKeys?: readonly string[];
  readonly prefixKey?: string;
}

function buildOtherCandidate(input: {
  parent: ParentFrame;
  keptNamed: readonly EntityPivotRawNode[];
  foldedCurrentNamed: readonly EntityPivotRawNode[];
  priorFoldedNodes: readonly EntityPivotRawNode[];
  currentUnresolved: EntityPivotRawNode | undefined;
  previousUnresolved: EntityPivotRawNode | undefined;
  previousByKey: ReadonlyMap<string, EntityPivotRawNode>;
  hasPrevious: boolean;
  bucketCount: number;
  priorBucketCount: number;
  siblingsOverlapping: boolean;
}): CandidateRow | null {
  const {
    parent,
    keptNamed,
    foldedCurrentNamed,
    priorFoldedNodes,
    currentUnresolved,
    previousUnresolved,
    previousByKey,
    hasPrevious,
    bucketCount,
    priorBucketCount,
    siblingsOverlapping,
  } = input;

  const otherValues = zeros(bucketCount);
  const priorOtherValues: number[] | null = hasPrevious
    ? zeros(priorBucketCount)
    : null;
  let otherTotal = 0;
  let otherCount: number | null;
  let priorOtherTotal: number | null = hasPrevious ? 0 : null;

  if (!siblingsOverlapping) {
    const kept = currentUnresolved
      ? [...keptNamed, currentUnresolved]
      : keptNamed;
    otherTotal = Math.max(
      0,
      parent.currentTotal - sumBy(kept, (node) => node.total),
    );
    otherCount = Math.max(
      0,
      parent.currentCount - sumBy(kept, (node) => node.count),
    );
    for (let i = 0; i < bucketCount; i++) {
      const keptBucket = sumBy(kept, (node) => node.values[i] ?? 0);
      otherValues[i] = Math.max(0, (parent.currentValues[i] ?? 0) - keptBucket);
    }
    if (hasPrevious && parent.previousValues !== null) {
      let priorKeptTotal = previousUnresolved?.total ?? 0;
      for (const node of keptNamed) {
        priorKeptTotal += previousByKey.get(node.key)?.total ?? 0;
      }
      priorOtherTotal = Math.max(
        0,
        (parent.previousTotal ?? 0) - priorKeptTotal,
      );
      for (let i = 0; i < priorBucketCount; i++) {
        let priorKeptBucket = previousUnresolved?.values[i] ?? 0;
        for (const node of keptNamed) {
          priorKeptBucket += previousByKey.get(node.key)?.values[i] ?? 0;
        }
        priorOtherValues![i] = Math.max(
          0,
          (parent.previousValues[i] ?? 0) - priorKeptBucket,
        );
      }
    }
  } else {
    for (const node of foldedCurrentNamed) {
      otherTotal += node.total;
      for (let i = 0; i < bucketCount; i++) {
        otherValues[i] = (otherValues[i] ?? 0) + (node.values[i] ?? 0);
      }
    }
    otherCount = null;
    if (hasPrevious) {
      let sumPrior = 0;
      for (const node of priorFoldedNodes) {
        sumPrior += node.total;
        for (let i = 0; i < priorBucketCount; i++) {
          priorOtherValues![i] =
            (priorOtherValues![i] ?? 0) + (node.values[i] ?? 0);
        }
      }
      priorOtherTotal = sumPrior;
    }
  }

  const hasCurrentOther =
    foldedCurrentNamed.length > 0 ||
    otherTotal > 0 ||
    otherValues.some((v) => v !== 0);
  const hasPriorOther =
    hasPrevious &&
    (priorFoldedNodes.length > 0 ||
      (priorOtherTotal ?? 0) > 0 ||
      (priorOtherValues?.some((v) => v !== 0) ?? false));

  if (!hasCurrentOther && !hasPriorOther) return null;

  const otherLabel =
    foldedCurrentNamed.length > 0
      ? `Other (${foldedCurrentNamed.length})`
      : hasCurrentOther
        ? "Other"
        : "Other (prior only)";

  return {
    key: OTHER_BUCKET,
    label: otherLabel,
    role: "other",
    values: otherValues,
    total: otherTotal,
    count: otherCount,
    previousValues: priorOtherValues,
    previousTotal: priorOtherTotal,
    overlapping: siblingsOverlapping,
    otherKeys: foldedCurrentNamed.map((node) => node.key),
  };
}

function collectParentCandidates(input: {
  parent: ParentFrame;
  depth: number;
  topN: number;
  seriesBudget: number;
  current: EntityPivotPeriodSnapshot;
  previous: EntityPivotPeriodSnapshot | null;
  bucketCount: number;
  priorBucketCount: number;
}): { candidates: CandidateRow[]; truncatedAtRoot: boolean } {
  const {
    parent,
    depth,
    topN,
    seriesBudget,
    current,
    previous,
    bucketCount,
    priorBucketCount,
  } = input;

  const currentByKey = new Map<string, EntityPivotRawNode>();
  for (const id of current.childrenByParent.get(parent.parentKey) ?? []) {
    const node = current.nodes.get(id);
    if (node) currentByKey.set(node.key, node);
  }
  const previousByKey = new Map<string, EntityPivotRawNode>();
  for (const id of previous?.childrenByParent.get(parent.parentKey) ?? []) {
    const node = previous?.nodes.get(id);
    if (node) previousByKey.set(node.key, node);
  }

  const siblingsOverlapping =
    parent.parentOverlapping ||
    [...currentByKey.values()].some((node) => node.overlapping) ||
    [...previousByKey.values()].some((node) => node.overlapping);

  const currentUnresolved = currentByKey.get(FILTER_NONE);
  const previousUnresolved = previousByKey.get(FILTER_NONE);
  const hasUnresolved = Boolean(currentUnresolved || previousUnresolved);

  const currentNamed = [...currentByKey.values()]
    .filter((node) => node.key !== FILTER_NONE && node.total > 0)
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));

  let effectiveTopN = topN;
  let truncatedAtRoot = false;
  if (depth === 0) {
    const reservedSlots = (hasUnresolved ? 1 : 0) + 1;
    const maxNamedAtRoot = Math.max(0, seriesBudget - reservedSlots);
    if (
      effectiveTopN > maxNamedAtRoot &&
      currentNamed.length > maxNamedAtRoot
    ) {
      effectiveTopN = maxNamedAtRoot;
      truncatedAtRoot = true;
    }
  }

  const keptNamed = currentNamed.slice(0, effectiveTopN);
  const foldedCurrentNamed = currentNamed.slice(effectiveTopN);
  const keptKeySet = new Set<string>([
    ...keptNamed.map((node) => node.key),
    ...(hasUnresolved ? [FILTER_NONE] : []),
  ]);
  const priorFoldedNodes = previous
    ? [...previousByKey.values()].filter((node) => !keptKeySet.has(node.key))
    : [];

  const candidates: CandidateRow[] = keptNamed.map((node) => {
    const prior = previousByKey.get(node.key);
    return {
      key: node.key,
      label: node.label,
      role: "named",
      values: [...node.values],
      total: node.total,
      count: node.count,
      previousValues: previous
        ? prior
          ? [...prior.values]
          : zeros(priorBucketCount)
        : null,
      previousTotal: previous ? (prior?.total ?? 0) : null,
      overlapping: siblingsOverlapping,
      prefixKey: prefixId(node.prefixKeys),
    };
  });

  const other = buildOtherCandidate({
    parent,
    keptNamed,
    foldedCurrentNamed,
    priorFoldedNodes,
    currentUnresolved,
    previousUnresolved,
    previousByKey,
    hasPrevious: previous !== null,
    bucketCount,
    priorBucketCount,
    siblingsOverlapping,
  });
  if (other) candidates.push(other);

  if (hasUnresolved) {
    const node = currentUnresolved ?? previousUnresolved!;
    candidates.push({
      key: FILTER_NONE,
      label: node.label,
      role: "unresolved",
      values: currentUnresolved
        ? [...currentUnresolved.values]
        : zeros(bucketCount),
      total: currentUnresolved?.total ?? 0,
      count: currentUnresolved?.count ?? 0,
      previousValues: previous
        ? previousUnresolved
          ? [...previousUnresolved.values]
          : zeros(priorBucketCount)
        : null,
      previousTotal: previous ? (previousUnresolved?.total ?? 0) : null,
      overlapping: siblingsOverlapping,
      prefixKey: prefixId(node.prefixKeys),
    });
  }

  return { candidates, truncatedAtRoot };
}

/**
 * Fold current and optional prior period snapshots into ordered `PlotSeriesOut[]`
 * with server-computed prefix subtotals, stable current-window membership,
 * unknown/Other parity, precise drill targets, and safe series/cell bounds.
 */
export function foldEntityPivot(input: {
  ctx: PlotSourceContext;
  dimensions: readonly EntityPivotDimension[];
  current: EntityPivotPeriodSnapshot;
  previous: EntityPivotPeriodSnapshot | null;
  buildDrill: EntityPivotDrillBuilder;
  bounds?: EntityPivotBounds;
}): { series: PlotSeriesOut[]; warnings: string[] } {
  const { ctx, dimensions, current, previous, buildDrill, bounds } = input;
  const bucketCount = ctx.spine.buckets.length;
  const priorBucketCount = previous?.bucketTotals.length ?? 0;

  const summary = plotSeries(ctx, {
    values: current.bucketTotals,
    compareValues: previous
      ? pairCompareValues(previous.bucketTotals, bucketCount)
      : null,
    total: current.total,
    compareTotal: previous ? previous.total : null,
    count: current.count,
    drill: buildDrill([], dimensions[0]),
  });

  if (dimensions.length === 0) {
    return { series: [summary], warnings: [] };
  }

  const exact = ctx.request.topN === 10_000;
  const maxSeries =
    bounds?.maxSeries ?? (exact ? 10_000 : MAX_ENTITY_PIVOT_SERIES);
  const maxCells =
    bounds?.maxCells ?? (exact ? 100_000 : MAX_ENTITY_PIVOT_CELLS);
  const cellsPerSeries = Math.max(
    1,
    bucketCount + (summary.compareValues?.length ?? 0),
  );
  const maxSeriesByCells = Math.floor(maxCells / cellsPerSeries);
  const seriesBudget = Math.min(maxSeries, maxSeriesByCells);
  if (seriesBudget < 1) {
    constraintViolation(
      "The pivot cannot fit one series in its cell budget. Choose a shorter window or a coarser interval.",
    );
  }
  const groupBudget = seriesBudget - (ctx.descriptor.additive ? 1 : 0);
  const topN = ctx.request.topN ?? DEFAULT_ENTITY_PIVOT_TOP_N;
  const multiDim = dimensions.length > 1;

  const emitted: PlotSeriesOut[] = [];
  let truncatedByBudget = false;

  let currentParents: ParentFrame[] = [
    {
      parentKey: ROOT_PARENT_KEY,
      pathSegments: [],
      drillSegments: [],
      currentValues: current.bucketTotals,
      currentCount: current.count,
      currentTotal: current.total,
      previousValues: previous ? previous.bucketTotals : null,
      previousTotal: previous ? previous.total : null,
      parentOverlapping: false,
    },
  ];

  for (let depth = 0; depth < dimensions.length; depth++) {
    const dim = dimensions[depth]!;
    const nextDim = dimensions[depth + 1];
    const nextParents: ParentFrame[] = [];

    for (const parent of currentParents) {
      const { candidates, truncatedAtRoot } = collectParentCandidates({
        parent,
        depth,
        topN,
        seriesBudget: groupBudget,
        current,
        previous,
        bucketCount,
        priorBucketCount,
      });
      if (truncatedAtRoot) truncatedByBudget = true;

      if (emitted.length + candidates.length > groupBudget) {
        truncatedByBudget = true;
        continue;
      }

      let namedRank = 0;
      for (const row of candidates) {
        const pathSegments: NonNullable<PlotSeriesOut["path"]> = [
          ...parent.pathSegments,
          { dimension: dim.groupBy, key: row.key, label: row.label },
        ];
        const drillSegments: EntityPivotPathDrillSegment[] = [
          ...parent.drillSegments,
          {
            dimension: dim,
            key: row.key,
            otherKeys: row.otherKeys,
          },
        ];
        const breakdownKey = multiDim
          ? prefixId(pathSegments.map((segment) => segment.key))
          : row.key;
        const breakdownLabel = multiDim
          ? pathSegments.map((segment) => segment.label).join(" · ")
          : row.label;

        emitted.push(
          plotSeries(ctx, {
            id: `${ctx.requestId}:${breakdownKey}`,
            path: pathSegments,
            role: row.role,
            rank: row.role === "named" ? namedRank++ : 0,
            label: breakdownLabel,
            breakdownKey,
            breakdownLabel,
            additive: ctx.descriptor.additive && !row.overlapping,
            values: row.values,
            total: row.total,
            count: row.count,
            compareValues: row.previousValues
              ? pairCompareValues(row.previousValues, bucketCount)
              : null,
            compareTotal: row.previousTotal,
            drill: buildDrill(
              drillSegments,
              row.key === OTHER_BUCKET ? undefined : nextDim,
            ),
          }),
        );

        if (
          depth < dimensions.length - 1 &&
          row.key !== OTHER_BUCKET &&
          row.prefixKey !== undefined
        ) {
          nextParents.push({
            parentKey: row.prefixKey,
            pathSegments,
            drillSegments,
            currentValues: row.values,
            currentCount: row.count ?? 0,
            currentTotal: row.total,
            previousValues: row.previousValues,
            previousTotal: row.previousTotal,
            parentOverlapping: row.overlapping,
          });
        }
      }
    }

    currentParents = nextParents;
  }

  if (ctx.descriptor.additive) {
    emitted.push({
      ...summary,
      id: `${ctx.requestId}:${ROLLUP_BUCKET}`,
      role: "rollup",
      rank: 0,
      breakdownKey: ROLLUP_BUCKET,
      breakdownLabel: "Total",
    });
  }

  // A prefix remains drawable if its children were collapsed by the budget.
  const parents = new Set(
    emitted.flatMap((series) =>
      series.path && series.path.length > 1
        ? [prefixId(series.path.slice(0, -1).map((p) => p.key))]
        : [],
    ),
  );
  for (const series of emitted) {
    if (series.path && parents.has(prefixId(series.path.map((p) => p.key))))
      series.role = "rollup";
  }
  const warnings: string[] = [];
  if (exact && truncatedByBudget)
    constraintViolation(
      "The full pivot exceeds its row budget. Choose a shorter window or fewer dimensions.",
    );
  if (truncatedByBudget) {
    warnings.push(
      `Pivot output reached the ${seriesBudget}-series / ${maxCells}-cell budget; some deeper rows remain collapsed. Narrow the date range, use a coarser interval, or reduce dimensions to inspect more rows.`,
    );
  }

  if (truncatedByBudget && emitted.length === 0) {
    return { series: [summary], warnings };
  }
  return { series: emitted, warnings };
}
