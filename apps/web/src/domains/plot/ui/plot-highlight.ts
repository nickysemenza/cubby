import type {
  PlotBucket,
  PlotGroupBy,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";

import type { EChartHighlightTarget } from "~/ui/data-ink/echarts-client";

import {
  areRequestFiltersEquivalent,
  findSeriesRequestForOutput,
  getSeriesDimensions,
  metricDateBasis,
  type ExploreHighlight,
} from "./explore-state";
import { formatPlotValue } from "./plot-format";
import {
  partialBucketIndex,
  positiveShareSeries,
  type EffectivePlotLayout,
} from "./plot-layout";
import type { BreakdownDisplayMode } from "./plot-options";

const OTHER_KEY = "__other__";

interface CanonicalPathStep {
  dimension: string;
  key: string;
}

interface PlotHighlightSeriesMatch {
  series: PlotSeriesOut;
  seriesMatched: boolean;
  bucketIndex: number | null;
  targets: readonly EChartHighlightTarget[];
}

export interface PlotHighlightResolution {
  /** Whether any compatible mark matched in this chart. */
  hasMatch: boolean;
  /** IDs of plotted series that matched (by dimension path, identity, or compatible bucket). */
  matchedSeriesIds: ReadonlySet<string>;
  /** Matched bucket index when date basis and bucket interval align, else null. */
  matchedBucketIndex: number | null;
  /** Per-series match details. */
  matches: readonly PlotHighlightSeriesMatch[];
  /** Declarative ECharts `dispatchAction` targets for the main single-canvas chart. */
  targets: readonly EChartHighlightTarget[];
  /** Concise keyboard/screen-reader summary of what is highlighted in this chart. */
  summary: string | null;
}

/** Normalize equivalent entity breakdown dimensions (e.g. `vendorId` <-> `vendor`). */
function canonicalizePlotDimension(dimension: PlotGroupBy): string {
  if (dimension === "vendorId") return "vendor";
  return dimension;
}

/** Extract canonical dimension path steps from a plotted series. */
function extractSeriesPath(
  series: Pick<PlotSeriesOut, "path">,
): CanonicalPathStep[] {
  if (!series.path || series.path.length === 0) return [];
  return series.path.map((step) => ({
    dimension: canonicalizePlotDimension(step.dimension),
    key: step.key,
  }));
}

/** Extract canonical dimension path steps from a desk highlight. */
function extractHighlightPath(
  highlight: ExploreHighlight,
): CanonicalPathStep[] {
  const fromSeries = extractSeriesPath(highlight.series);
  if (fromSeries.length > 0) return fromSeries;
  if (highlight.dimension && highlight.key) {
    return [
      {
        dimension: canonicalizePlotDimension(highlight.dimension),
        key: highlight.key,
      },
    ];
  }
  return [];
}

/**
 * Find the exact matching bucket index when both bucket key and calendar span
 * (`start`..`end`) match, preventing day/week/month interval mismatches.
 */
export function findCompatibleBucketIndex(
  buckets: readonly PlotBucket[],
  sourceBucket: PlotBucket | null | undefined,
): number | null {
  if (!sourceBucket) return null;
  const idx = buckets.findIndex(
    (b) =>
      b.key === sourceBucket.key &&
      b.start === sourceBucket.start &&
      b.end === sourceBucket.end,
  );
  return idx >= 0 ? idx : null;
}

interface DimensionMatchResult {
  matched: boolean;
  conflicts: boolean;
}

function matchSeriesDimension(
  target: PlotSeriesOut,
  highlight: ExploreHighlight,
  sourcePath: readonly CanonicalPathStep[],
  context: {
    isSamePanel: boolean;
    targetRequest?: PlotSeriesRequest;
  },
): DimensionMatchResult {
  // Exact same query result series reference (e.g. source panel itself), including Other & ungrouped.
  if (target === highlight.series) {
    return { matched: true, conflicts: false };
  }

  const targetPath = extractSeriesPath(target);

  // Never treat Other membership as shared across different populations.
  const targetIsOther =
    target.role === "other" || target.breakdownKey === OTHER_KEY;
  const sourceIsOther =
    highlight.series.role === "other" || highlight.key === OTHER_KEY;
  if (targetIsOther && sourceIsOther) {
    return { matched: false, conflicts: true };
  }
  if (targetIsOther && targetPath.length === 0) {
    return { matched: false, conflicts: true };
  }

  // Conflicting populations cannot match by date alone, even if only
  // one side has a breakdown.
  const sameMetric = target.metric === highlight.series.metric;
  const bothHaveScope = Boolean(highlight.sourceScope && context.targetRequest);
  const sameMetricFiltersEquivalent =
    sameMetric && bothHaveScope
      ? areRequestFiltersEquivalent(
          highlight.sourceScope!.filters,
          context.targetRequest!.filters,
        )
      : false;
  if (
    sameMetric &&
    (highlight.sourceScope || context.targetRequest) &&
    !sameMetricFiltersEquivalent
  ) {
    return { matched: false, conflicts: true };
  }
  if (sourcePath.length > 0 && targetPath.length > 0) {
    const sourceByDim = new Map(sourcePath.map((s) => [s.dimension, s]));
    const commonSteps = targetPath.filter((t) => sourceByDim.has(t.dimension));
    if (commonSteps.length === 0) {
      // Orthogonal dimensions (e.g. category vs vendor): no series match and no conflict.
      return { matched: false, conflicts: false };
    }
    for (const targetStep of commonSteps) {
      const sourceStep = sourceByDim.get(targetStep.dimension)!;
      // Never match `__other__` across different populations.
      if (targetStep.key === OTHER_KEY || sourceStep.key === OTHER_KEY) {
        return { matched: false, conflicts: true };
      }
      if (targetStep.key !== sourceStep.key) {
        return { matched: false, conflicts: true };
      }
    }
    return { matched: true, conflicts: false };
  }

  // Ungrouped requests: use exact reference identity in the same panel, and fail
  // closed cross-panel unless both sides prove equivalent effective request scopes.
  const bothUngrouped =
    sourcePath.length === 0 &&
    targetPath.length === 0 &&
    target.breakdownKey === null &&
    highlight.series.breakdownKey === null &&
    target.role !== "unresolved" &&
    highlight.series.role !== "unresolved";

  if (bothUngrouped) {
    if (context.isSamePanel) {
      return { matched: false, conflicts: true };
    }

    const hasProvenEquivalentScope =
      highlight.sourceScope !== undefined &&
      highlight.sourceScope.requestId === highlight.series.requestId &&
      highlight.sourceScope.metric === highlight.series.metric &&
      context.targetRequest !== undefined &&
      context.targetRequest.metric === target.metric &&
      getSeriesDimensions(context.targetRequest).length === 0 &&
      (sameMetric
        ? sameMetricFiltersEquivalent
        : areRequestFiltersEquivalent(
            highlight.sourceScope.filters,
            context.targetRequest.filters,
          ));

    if (!hasProvenEquivalentScope) {
      return { matched: false, conflicts: true };
    }

    if (sameMetric) {
      return { matched: true, conflicts: false };
    }
    return { matched: false, conflicts: false };
  }

  return { matched: false, conflicts: false };
}

function usesPartialLineSplit(
  layout: EffectivePlotLayout,
  breakdownMode: BreakdownDisplayMode,
  plottedCount: number,
  prefersBar: boolean,
): boolean {
  if (layout === "normalized") return true;
  if (layout === "breakdown") return breakdownMode === "trends";
  if (layout === "lanes") return !prefersBar;
  if (layout === "overlay") {
    return !(plottedCount === 1 && prefersBar);
  }
  return false;
}

function lineSeriesIdsForHighlight(
  seriesId: string,
  partialIndex: number | null,
  dataIndex: number | null,
): string[] {
  if (partialIndex === null) return [seriesId];
  if (partialIndex === 0) return [`${seriesId}:partial`];
  if (dataIndex === null) return [seriesId, `${seriesId}:partial`];
  if (dataIndex >= partialIndex) return [`${seriesId}:partial`];
  return [seriesId];
}

function formatSingleSeriesHighlightSummary(
  series: PlotSeriesOut,
  bucket: PlotBucket | null,
  bucketIndex: number | null,
): string {
  const parts = [series.label];
  if (bucket && bucketIndex !== null) {
    parts.push(bucket.label);
    const val = series.values[bucketIndex];
    if (val !== null && val !== undefined) {
      parts.push(formatPlotValue(val, series.unit));
    }
  } else if (series.total !== null) {
    parts.push(formatPlotValue(series.total, series.unit));
  }
  return `Highlighted: ${parts.join(" · ")}`;
}

function buildHighlightSummary(opts: {
  highlight: ExploreHighlight;
  matches: readonly PlotHighlightSeriesMatch[];
  matchedBucket: PlotBucket | null;
}): string {
  const { highlight, matches, matchedBucket } = opts;
  const seriesMatches = matches.filter((m) => m.seriesMatched);

  if (seriesMatches.length === 1) {
    const only = seriesMatches[0]!;
    return formatSingleSeriesHighlightSummary(
      only.series,
      matchedBucket,
      only.bucketIndex,
    );
  }
  if (seriesMatches.length > 1) {
    const parts = [highlight.label];
    if (matchedBucket) parts.push(matchedBucket.label);
    parts.push(`${seriesMatches.length} matching series`);
    return `Highlighted: ${parts.join(" · ")}`;
  }
  // Bucket-only matches always originate from a valid compatible bucket index.
  return `Highlighted: ${matchedBucket!.label}`;
}

const EMPTY_RESOLUTION: PlotHighlightResolution = {
  hasMatch: false,
  matchedSeriesIds: new Set(),
  matchedBucketIndex: null,
  matches: [],
  targets: [],
  summary: null,
};

/**
 * Resolve which series and/or buckets in a `PlotCanvas` correspond to a desk
 * `ExploreHighlight`, producing declarative ECharts `dispatchAction` targets
 * and an accessible summary without mutating axes, totals, or chart options.
 */
export function resolvePlotHighlight(opts: {
  highlight: ExploreHighlight | null | undefined;
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  layout: EffectivePlotLayout;
  breakdownMode: BreakdownDisplayMode;
  negativeKeys?: ReadonlySet<string>;
  /** Optional predicate for whether a series is drawn as bars (overlay/lanes). */
  isBarSeries?: (series: PlotSeriesOut) => boolean;
  /** Optional panel ID of the target chart so same-panel identity is explicit. */
  panelId?: string;
  /** Optional effective requests for the target chart (from `evaluatePanelFilters`). */
  requests?: readonly PlotSeriesRequest[];
}): PlotHighlightResolution {
  const { highlight, data, plotted, layout, breakdownMode } = opts;
  if (!highlight || plotted.length === 0) return EMPTY_RESOLUTION;

  const isSamePanel =
    (opts.panelId !== undefined && opts.panelId === highlight.sourcePanelId) ||
    data.series.includes(highlight.series) ||
    plotted.includes(highlight.series);
  const sourcePath = extractHighlightPath(highlight);
  const timeAxis = layout !== "donut" && layout !== "scatter";
  const compatibleBucketIdx = timeAxis
    ? findCompatibleBucketIndex(data.buckets, highlight.bucket)
    : null;
  const partialIndex = partialBucketIndex(data);

  const rawMatches: Array<Omit<PlotHighlightSeriesMatch, "targets">> = [];
  let anySeriesMatched = false;

  for (const s of plotted) {
    const targetRequest = findSeriesRequestForOutput(opts.requests, s);
    const dim = matchSeriesDimension(s, highlight, sourcePath, {
      isSamePanel,
      targetRequest,
    });
    if (dim.conflicts) continue;

    const sameDateBasis = metricDateBasis(s.metric) === highlight.dateBasis;
    const bucketIdx = sameDateBasis ? compatibleBucketIdx : null;

    if (dim.matched) {
      anySeriesMatched = true;
      rawMatches.push({
        series: s,
        seriesMatched: true,
        bucketIndex: bucketIdx,
      });
    } else if (bucketIdx !== null) {
      rawMatches.push({
        series: s,
        seriesMatched: false,
        bucketIndex: bucketIdx,
      });
    }
  }

  // If any series matched on dimension path, do not also highlight unrelated
  // non-matching series solely by bucket.
  const selectedMatches = anySeriesMatched
    ? rawMatches.filter((m) => m.seriesMatched)
    : rawMatches;

  if (selectedMatches.length === 0) return EMPTY_RESOLUTION;

  const matchedSeriesIds = new Set(selectedMatches.map((m) => m.series.id));
  const firstBucketIdx =
    selectedMatches.find((m) => m.bucketIndex !== null)?.bucketIndex ?? null;
  const matchedBucket =
    firstBucketIdx !== null ? (data.buckets[firstBucketIdx] ?? null) : null;

  const positiveDonut =
    layout === "donut" ? positiveShareSeries(plotted, opts.negativeKeys) : null;
  const effectiveMatches: PlotHighlightSeriesMatch[] = [];
  const targets: EChartHighlightTarget[] = [];

  for (const m of selectedMatches) {
    const matchTargets: EChartHighlightTarget[] = [];
    if (positiveDonut) {
      const sliceIndex = positiveDonut.findIndex((s) => s.id === m.series.id);
      if (sliceIndex >= 0) {
        matchTargets.push({ seriesIndex: 0, dataIndex: sliceIndex });
      }
    } else if (layout !== "scatter") {
      const prefersBar = opts.isBarSeries ? opts.isBarSeries(m.series) : false;
      const isPartialLine = usesPartialLineSplit(
        layout,
        breakdownMode,
        plotted.length,
        prefersBar,
      );
      const seriesIds = isPartialLine
        ? lineSeriesIdsForHighlight(m.series.id, partialIndex, m.bucketIndex)
        : [m.series.id];
      for (const seriesId of seriesIds) {
        matchTargets.push(
          m.bucketIndex !== null
            ? { seriesId, dataIndex: m.bucketIndex }
            : { seriesId },
        );
      }
    }
    effectiveMatches.push({ ...m, targets: matchTargets });
    targets.push(...matchTargets);
  }

  if (layout === "donut" && targets.length === 0) {
    return EMPTY_RESOLUTION;
  }

  return {
    hasMatch: true,
    matchedSeriesIds,
    matchedBucketIndex: firstBucketIdx,
    matches: effectiveMatches,
    targets,
    summary: buildHighlightSummary({
      highlight,
      matches: effectiveMatches,
      matchedBucket,
    }),
  };
}

/**
 * Resolve highlight targets and summary for a single lane in `PlotLanesView`.
 */
export function resolveLaneHighlight(opts: {
  resolution: PlotHighlightResolution;
  series: PlotSeriesOut;
  data: PlotQueryOutput;
}): {
  matched: boolean;
  targets: readonly EChartHighlightTarget[];
  summary: string | null;
} {
  const match = opts.resolution.matches.find(
    (m) => m.series.id === opts.series.id,
  );
  if (!match) {
    return { matched: false, targets: [], summary: null };
  }

  const bucket =
    match.bucketIndex !== null
      ? (opts.data.buckets[match.bucketIndex] ?? null)
      : null;

  return {
    matched: true,
    targets: match.targets,
    summary: formatSingleSeriesHighlightSummary(
      opts.series,
      bucket,
      match.bucketIndex,
    ),
  };
}
