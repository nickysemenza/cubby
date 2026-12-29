import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { PlotSeriesOut } from "@cubby/schemas/plot";

import { plainDateDaysBetween } from "~/lib/household-date";
import { summarizeAiUsage } from "~/server/ai/repo/ai-usage";
import { constraintViolation } from "~/server/errors/app-error";

import { OTHER_BUCKET, ROLLUP_BUCKET } from "../fold";
import { bucketKeyForDate, pairCompareValues, type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  plotSeries,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

const GROUP_COLUMNS = {
  aiFeature: "feature",
  aiModel: "model",
  aiProvider: "provider",
  aiTransport: "transport",
} as const;

export type AiPlotDimension = keyof typeof GROUP_COLUMNS;

const DEFAULT_AI_PLOT_TOP_N = 7;
export const AI_UNTRUNCATED_PIVOT_TOP_N = 10_000;
const MAX_AI_PIVOT_CELLS = 100_000;

export interface AiUsagePlotRow {
  day: string;
  feature: string | null | undefined;
  model: string | null | undefined;
  provider: string | null | undefined;
  transport: string | null | undefined;
  chargedCost: number;
  standardCost: number;
  count: number;
  chargedUnpricedCount?: number;
  standardUnpricedCount?: number;
}

interface AiPathSegment {
  dimension: AiPlotDimension;
  key: string;
  label: string;
}

interface AiPivotNode {
  depth: number;
  path: AiPathSegment[];
  values: number[];
  sampleCounts: number[];
  total: number;
  count: number;
  unpricedCount: number;
}

interface AiPeriodStore {
  bucketCount: number;
  nodes: Map<string, AiPivotNode>;
  childrenByParent: Map<string, Set<string>>;
}

const ROOT_PATH_ID = "[]";
const UNKNOWN_LABEL = "Unknown";

function zeros(length: number): number[] {
  return Array<number>(length).fill(0);
}

function hasNonZero(values: readonly number[], total: number): boolean {
  return total !== 0 || values.some((value) => value !== 0);
}

function roundCost(value: number | null): number | null {
  if (value === null) return null;
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function formatMetricValue(
  metric: string,
  value: number | null,
): number | null {
  if (value === null) return null;
  if (metric === "ai.calls_count") return value === 0 ? 0 : value;
  return roundCost(value);
}

function resolveAiDimensions(ctx: PlotSourceContext): AiPlotDimension[] {
  const raw =
    ctx.request.dimensions && ctx.request.dimensions.length > 0
      ? ctx.request.dimensions
      : ctx.request.groupBy
        ? [ctx.request.groupBy]
        : [];
  const unique: AiPlotDimension[] = [];
  for (const dim of raw) {
    if (
      Object.hasOwn(GROUP_COLUMNS, dim) &&
      !unique.includes(dim as AiPlotDimension)
    ) {
      unique.push(dim as AiPlotDimension);
    }
    if (unique.length === 3) break;
  }
  return unique;
}

function normalizeAiDimensionValue(raw: string | null | undefined): {
  key: string;
  label: string;
} {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    trimmed.length === 0 ||
    trimmed === FILTER_NONE ||
    trimmed.toLowerCase() === "unknown"
  ) {
    return { key: FILTER_NONE, label: UNKNOWN_LABEL };
  }
  return { key: trimmed, label: trimmed };
}

function internalPathId(
  path: readonly Pick<AiPathSegment, "dimension" | "key">[],
): string {
  if (path.length === 0) return ROOT_PATH_ID;
  return JSON.stringify(
    path.map((segment) => [segment.dimension, segment.key]),
  );
}

function encodeWireBreakdownKey(
  dimensions: readonly AiPlotDimension[],
  path: readonly AiPathSegment[],
): string {
  if (dimensions.length === 1 && path.length === 1) {
    return path[0]!.key;
  }
  return path.map((segment) => `${segment.dimension}=${segment.key}`).join("|");
}

function emptyNode(path: AiPathSegment[], bucketCount: number): AiPivotNode {
  return {
    depth: path.length,
    path,
    values: zeros(bucketCount),
    sampleCounts: zeros(bucketCount),
    total: 0,
    count: 0,
    unpricedCount: 0,
  };
}

function buildAiPeriodStore(params: {
  rows: readonly AiUsagePlotRow[];
  metric: string;
  dimensions: readonly AiPlotDimension[];
  dateFrom: string;
  dateTo: string;
  granularity: PlotSourceContext["granularity"];
  spine: TimeSpine;
}): AiPeriodStore {
  const { rows, metric, dimensions, dateFrom, dateTo, granularity, spine } =
    params;
  const bucketCount = spine.buckets.length;
  const nodes = new Map<string, AiPivotNode>();
  const childrenByParent = new Map<string, Set<string>>();

  const ensureNode = (path: AiPathSegment[]): AiPivotNode => {
    const id = internalPathId(path);
    let node = nodes.get(id);
    if (!node) {
      node = emptyNode(path, bucketCount);
      nodes.set(id, node);
      if (path.length > 0) {
        const parentId = internalPathId(path.slice(0, -1));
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

  const root = ensureNode([]);

  for (const row of rows) {
    if (row.day < dateFrom || row.day > dateTo) continue;
    const index = spine.indexByKey.get(bucketKeyForDate(row.day, granularity));
    if (index === undefined) continue;

    const callCount = Number(row.count);
    const value =
      metric === "ai.charged_cost"
        ? Number(row.chargedCost)
        : metric === "ai.standard_cost"
          ? Number(row.standardCost)
          : callCount;
    const unpriced =
      metric === "ai.charged_cost"
        ? Number(row.chargedUnpricedCount ?? 0)
        : metric === "ai.standard_cost"
          ? Number(row.standardUnpricedCount ?? 0)
          : 0;

    root.values[index]! += value;
    root.sampleCounts[index]! += callCount;
    root.total += value;
    root.count += callCount;
    root.unpricedCount += unpriced;

    if (dimensions.length === 0) continue;

    const fullPath: AiPathSegment[] = dimensions.map((dimension) => {
      const column = GROUP_COLUMNS[dimension];
      const { key, label } = normalizeAiDimensionValue(row[column]);
      return { dimension, key, label };
    });

    for (let depth = 1; depth <= dimensions.length; depth++) {
      const node = ensureNode(fullPath.slice(0, depth));
      node.values[index]! += value;
      node.sampleCounts[index]! += callCount;
      node.total += value;
      node.count += callCount;
      node.unpricedCount += unpriced;
    }
  }

  return { bucketCount, nodes, childrenByParent };
}

function buildMeta(
  sampleCounts: number[],
  quality: NonNullable<NonNullable<PlotSeriesOut["meta"]>["quality"]>,
  unpricedCount: number,
): PlotSeriesOut["meta"] {
  return {
    sampleCounts,
    quality,
    ...(unpricedCount > 0 ? { unpricedCount } : {}),
  };
}

/**
 * Pure AI pivot fold over authorized `summarizeAiUsage` rows.
 * Supports 0..3 ordered categorical dimensions plus independent time buckets,
 * with server-computed prefix subtotals (`role: "rollup"`, pathed),
 * one unpathed grand total (`role: "rollup"`), exact `Other`, `Unknown`,
 * optional period comparison when `ctx.descriptor.supportsCompare` is enabled,
 * and untruncated pivot output when `ctx.request.topN === 10_000` (capped at
 * 100,000 cells with an explicit `CONSTRAINT_VIOLATION` failure).
 */
export function buildAiPlotResult(params: {
  ctx: PlotSourceContext;
  currentRows: readonly AiUsagePlotRow[];
  previousRows?: readonly AiUsagePlotRow[] | null;
}): PlotSourceResult {
  const { ctx, currentRows, previousRows = null } = params;
  const { dateFrom, dateTo, granularity, spine, request } = ctx;
  const metric = request.metric;
  const dimensions = resolveAiDimensions(ctx);

  const supportsCompare =
    ctx.descriptor.supportsCompare &&
    ctx.compare !== "none" &&
    ctx.compareRange !== null &&
    ctx.compareSpine !== null &&
    previousRows !== null;

  const current = buildAiPeriodStore({
    rows: currentRows,
    metric,
    dimensions,
    dateFrom,
    dateTo,
    granularity,
    spine,
  });

  const previous =
    supportsCompare && ctx.compareRange && ctx.compareSpine
      ? buildAiPeriodStore({
          rows: previousRows,
          metric,
          dimensions,
          dateFrom: ctx.compareRange.dateFrom,
          dateTo: ctx.compareRange.dateTo,
          granularity,
          spine: ctx.compareSpine,
        })
      : null;

  const bucketCount = spine.buckets.length;
  const quality: NonNullable<NonNullable<PlotSeriesOut["meta"]>["quality"]> =
    spine.buckets.map((bucket) => (bucket.isPartial ? "partial" : "observed"));

  const formatValues = (values: readonly number[]) =>
    values.map((value) => formatMetricValue(metric, value));

  const formatCompareValues = (priorValues: readonly number[] | null) =>
    priorValues
      ? pairCompareValues(formatValues(priorValues), bucketCount)
      : null;

  const rootCurrent = current.nodes.get(ROOT_PATH_ID)!;
  const rootPrevious = previous?.nodes.get(ROOT_PATH_ID) ?? null;

  const summary = plotSeries(ctx, {
    values: formatValues(rootCurrent.values),
    compareValues: formatCompareValues(rootPrevious?.values ?? null),
    total: formatMetricValue(metric, rootCurrent.total),
    compareTotal: rootPrevious
      ? formatMetricValue(metric, rootPrevious.total)
      : null,
    count: rootCurrent.count,
    meta: buildMeta(
      rootCurrent.sampleCounts,
      quality,
      rootCurrent.unpricedCount,
    ),
  });

  if (dimensions.length === 0) {
    return { series: [summary], warnings: [] };
  }

  const isUntruncated = request.topN === AI_UNTRUNCATED_PIVOT_TOP_N;
  const effectiveTopN = isUntruncated
    ? Number.POSITIVE_INFINITY
    : (request.topN ?? DEFAULT_AI_PLOT_TOP_N);
  const cellWidth = Math.max(
    1,
    bucketCount + (previous ? previous.bucketCount : 0),
  );

  const series: PlotSeriesOut[] = [];
  let namedRank = 0;

  const pushSeries = (item: PlotSeriesOut) => {
    const nextCount = series.length + 1;
    if (nextCount * cellWidth > MAX_AI_PIVOT_CELLS) {
      constraintViolation(
        "AI pivot output exceeds the 100,000-cell limit. Narrow the date range, use a coarser interval, or reduce dimensions.",
      );
    }
    series.push(item);
  };

  const emitLevel = (parentPath: AiPathSegment[], depth: number): void => {
    const dim = dimensions[depth]!;
    const parentId = internalPathId(parentPath);
    const isLeafLevel = depth === dimensions.length - 1;

    const currentChildIds = current.childrenByParent.get(parentId) ?? new Set();
    const previousChildIds =
      previous?.childrenByParent.get(parentId) ?? new Set();

    const currentChildren: AiPivotNode[] = [];
    for (const childId of currentChildIds) {
      const node = current.nodes.get(childId);
      if (node) currentChildren.push(node);
    }

    const previousChildrenByKey = new Map<string, AiPivotNode>();
    for (const childId of previousChildIds) {
      const node = previous?.nodes.get(childId);
      if (node) previousChildrenByKey.set(node.path[depth]!.key, node);
    }

    const currentUnresolved = currentChildren.find(
      (node) => node.path[depth]!.key === FILTER_NONE,
    );
    const previousUnresolved = previousChildrenByKey.get(FILTER_NONE);
    const hasUnresolved = Boolean(currentUnresolved || previousUnresolved);

    const currentNamed = currentChildren
      .filter(
        (node) =>
          node.path[depth]!.key !== FILTER_NONE &&
          (node.count > 0 ||
            node.unpricedCount > 0 ||
            hasNonZero(node.values, node.total)),
      )
      .sort(
        (a, b) =>
          Math.abs(b.total) - Math.abs(a.total) ||
          a.path[depth]!.key.localeCompare(b.path[depth]!.key),
      );

    const keptNamed = currentNamed.slice(0, effectiveTopN);
    const foldedNamed = currentNamed.slice(effectiveTopN);
    const keptKeySet = new Set<string>([
      ...keptNamed.map((node) => node.path[depth]!.key),
      ...(hasUnresolved ? [FILTER_NONE] : []),
    ]);

    const currentOtherNodes = currentChildren.filter(
      (node) => !keptKeySet.has(node.path[depth]!.key),
    );
    const previousOtherNodes = previous
      ? [...previousChildrenByKey.values()].filter(
          (node) => !keptKeySet.has(node.path[depth]!.key),
        )
      : [];

    const emitNode = (node: AiPivotNode, unresolved: boolean) => {
      const key = node.path[depth]!.key;
      const priorNode = previousChildrenByKey.get(key);
      const priorValues = previous
        ? (priorNode?.values ?? zeros(previous.bucketCount))
        : null;
      const priorTotal = previous ? (priorNode?.total ?? 0) : null;
      const breakdownKey = encodeWireBreakdownKey(dimensions, node.path);
      const breakdownLabel = node.path
        .map((segment) => segment.label)
        .join(" · ");

      if (isLeafLevel) {
        const role: PlotSeriesOut["role"] = unresolved ? "unresolved" : "named";
        pushSeries(
          plotSeries(ctx, {
            id: `${ctx.requestId}:${breakdownKey}`,
            path: node.path.map(({ dimension, key: segKey, label }) => ({
              dimension,
              key: segKey,
              label,
            })),
            role,
            rank: role === "named" ? namedRank++ : 0,
            label: breakdownLabel,
            breakdownKey,
            breakdownLabel,
            values: formatValues(node.values),
            compareValues: formatCompareValues(priorValues),
            total: formatMetricValue(metric, node.total),
            compareTotal: formatMetricValue(metric, priorTotal),
            count: node.count,
            meta: buildMeta(node.sampleCounts, quality, node.unpricedCount),
          }),
        );
      } else {
        pushSeries(
          plotSeries(ctx, {
            id: `${ctx.requestId}:rollup:${breakdownKey}`,
            path: node.path.map(({ dimension, key: segKey, label }) => ({
              dimension,
              key: segKey,
              label,
            })),
            role: "rollup",
            rank: 0,
            label: breakdownLabel,
            breakdownKey,
            breakdownLabel,
            values: formatValues(node.values),
            compareValues: formatCompareValues(priorValues),
            total: formatMetricValue(metric, node.total),
            compareTotal: formatMetricValue(metric, priorTotal),
            count: node.count,
            meta: buildMeta(node.sampleCounts, quality, node.unpricedCount),
          }),
        );
        emitLevel(node.path, depth + 1);
      }
    };

    for (const node of keptNamed) {
      emitNode(node, false);
    }

    const otherValues = zeros(bucketCount);
    const otherSampleCounts = zeros(bucketCount);
    let otherTotal = 0;
    let otherCount = 0;
    let otherUnpricedCount = 0;
    for (const node of currentOtherNodes) {
      otherTotal += node.total;
      otherCount += node.count;
      otherUnpricedCount += node.unpricedCount;
      for (let i = 0; i < bucketCount; i++) {
        otherValues[i]! += node.values[i] ?? 0;
        otherSampleCounts[i]! += node.sampleCounts[i] ?? 0;
      }
    }

    const priorOtherValues = previous ? zeros(previous.bucketCount) : null;
    let priorOtherTotal: number | null = previous ? 0 : null;
    if (previous && priorOtherValues) {
      let sumPrior = 0;
      for (const node of previousOtherNodes) {
        sumPrior += node.total;
        for (let i = 0; i < previous.bucketCount; i++) {
          priorOtherValues[i]! += node.values[i] ?? 0;
        }
      }
      priorOtherTotal = sumPrior;
    }

    const foldedCount = foldedNamed.length;
    const hasCurrentOther =
      foldedCount > 0 ||
      otherCount > 0 ||
      otherUnpricedCount > 0 ||
      hasNonZero(otherValues, otherTotal);
    const hasPreviousOther =
      priorOtherValues !== null &&
      (previousOtherNodes.some(
        (node) => node.count > 0 || node.unpricedCount > 0,
      ) ||
        hasNonZero(priorOtherValues, priorOtherTotal ?? 0));

    if (hasCurrentOther || hasPreviousOther) {
      const otherLabel =
        foldedCount > 0
          ? `Other (${foldedCount})`
          : hasCurrentOther
            ? "Other"
            : "Other (prior only)";
      const otherPath: AiPathSegment[] = [
        ...parentPath,
        { dimension: dim, key: OTHER_BUCKET, label: otherLabel },
      ];
      const breakdownKey = encodeWireBreakdownKey(dimensions, otherPath);
      const breakdownLabel = otherPath
        .map((segment) => segment.label)
        .join(" · ");
      pushSeries(
        plotSeries(ctx, {
          id: `${ctx.requestId}:${breakdownKey}`,
          path: otherPath.map(({ dimension, key: segKey, label }) => ({
            dimension,
            key: segKey,
            label,
          })),
          role: "other",
          rank: 0,
          label: breakdownLabel,
          breakdownKey,
          breakdownLabel,
          values: formatValues(otherValues),
          compareValues: formatCompareValues(priorOtherValues),
          total: formatMetricValue(metric, otherTotal),
          compareTotal: formatMetricValue(metric, priorOtherTotal),
          count: otherCount,
          meta: buildMeta(otherSampleCounts, quality, otherUnpricedCount),
        }),
      );
    }

    if (hasUnresolved) {
      const unresolvedPath: AiPathSegment[] = [
        ...parentPath,
        { dimension: dim, key: FILTER_NONE, label: UNKNOWN_LABEL },
      ];
      emitNode(
        currentUnresolved ?? emptyNode(unresolvedPath, bucketCount),
        true,
      );
    }
  };

  emitLevel([], 0);

  if (ctx.descriptor.additive) {
    pushSeries({
      ...summary,
      id: `${ctx.requestId}:${ROLLUP_BUCKET}`,
      role: "rollup",
      rank: 0,
      breakdownKey: ROLLUP_BUCKET,
      breakdownLabel: "Total",
    });
  }

  return { series, warnings: [] };
}

export async function runAiPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const { dateFrom, dateTo } = ctx;
  const loadRange = (from: string, to: string) => {
    const days = plainDateDaysBetween(from, to) + 1;
    return memoizePlotQuery(ctx, JSON.stringify(["ai", from, to]), () =>
      summarizeAiUsage(ctx.operationContext.db, days, "by_feature", to),
    );
  };

  const supportsCompare =
    ctx.descriptor.supportsCompare &&
    ctx.compare !== "none" &&
    ctx.compareRange !== null &&
    ctx.compareSpine !== null;

  const [currentRows, previousRows] = await Promise.all([
    loadRange(dateFrom, dateTo),
    supportsCompare && ctx.compareRange
      ? loadRange(ctx.compareRange.dateFrom, ctx.compareRange.dateTo)
      : Promise.resolve(null),
  ]);

  return buildAiPlotResult({
    ctx,
    currentRows,
    previousRows,
  });
}
