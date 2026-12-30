import type {
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";

import { formatCount } from "~/lib/number-format";

import { sumTotals, summablePlotSeries } from "./plot-readout";

export type EffectivePlotLayout = Exclude<PlotLayoutMode, "auto">;

/** Suffixes PlotCanvas appends to derived ECharts series (compare, trend, gap bridge). */
const AUX_SERIES_SUFFIX = /__(?:compare|trend|gap_bridge|trend_gap_bridge)$/;
/** The dashed tail `splitPartialLineSeries` draws into a partial bucket. */
const PARTIAL_SUFFIX = /:partial$/;
/** Synthetic overlay series drawn on breakdown charts. */
export const PRIOR_TOTAL_SERIES_ID = "__prior_total__";
export const NET_TOTAL_SERIES_ID = "__net_total__";
/** Empty carriers for the zero line and the import horizon. */
export const ZERO_SERIES_ID = "__zero__";
export const HORIZON_SERIES_ID = "__horizon__";

/** Strip the derived compare/trend/partial suffix back to the plot series id. */
export function baseSeriesId(seriesId: string | undefined): string | undefined {
  return seriesId?.replace(PARTIAL_SUFFIX, "").replace(AUX_SERIES_SUFFIX, "");
}

/** True for overlay lines that are not a clickable plot series. */
export function isAuxSeriesId(seriesId: string | undefined): boolean {
  if (!seriesId) return false;
  const id = seriesId.replace(PARTIAL_SUFFIX, "");
  return (
    id === PRIOR_TOTAL_SERIES_ID ||
    id === NET_TOTAL_SERIES_ID ||
    id === ZERO_SERIES_ID ||
    id === HORIZON_SERIES_ID ||
    id.startsWith("band:") ||
    AUX_SERIES_SUFFIX.test(id)
  );
}

/**
 * Separate `role: "rollup"` totals from the series that are drawn. A grouped
 * additive or percentile request returns its ungrouped rollup in the same
 * response; it feeds headline totals, compare baselines, and the net line but
 * never stacks beside its own breakdown.
 */
export function splitRollupSeries(series: readonly PlotSeriesOut[]): {
  plotted: PlotSeriesOut[];
  rollups: PlotSeriesOut[];
} {
  const plotted: PlotSeriesOut[] = [];
  const rollups: PlotSeriesOut[] = [];
  for (const s of series) {
    if (s.role !== "rollup") plotted.push(s);
    else if (!s.path?.length) rollups.push(s);
  }
  return { plotted, rollups };
}

/** Index of the first in-progress bucket, or null when every bucket is settled. */
export function partialBucketIndex(data: PlotQueryOutput): number | null {
  const index = data.buckets.findIndex((b) => b.isPartial);
  return index < 0 ? null : index;
}

/** Plotted series with strictly positive totals, excluding negated keys, in input order. */
export function positiveShareSeries(
  plotted: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): PlotSeriesOut[] {
  return plotted.filter(
    (s) =>
      !(s.breakdownKey !== null && negativeKeys?.has(s.breakdownKey)) &&
      (s.total ?? 0) > 0,
  );
}

/** True when any drawn series contains negative values/totals (or active negated keys). */
export function hasSignedValues(
  series: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): boolean {
  return series.some((s) => {
    if (s.role === "rollup") return false;
    const isNegated =
      s.breakdownKey !== null && Boolean(negativeKeys?.has(s.breakdownKey));
    const isSigned = (v: number | null | undefined) =>
      v !== null &&
      v !== undefined &&
      Number.isFinite(v) &&
      (isNegated ? v !== 0 : v < 0);
    return isSigned(s.total) || s.values.some(isSigned);
  });
}

/**
 * Ranked share bars and 100% share layouts only mean something when siblings
 * add up to a nonnegative whole: one request, one unit, every series flagged
 * `additive`, and no negative / negated contributions.
 */
export function canUseShareLayout(
  series: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): boolean {
  return shareLayoutUnavailableReason(series, negativeKeys) === null;
}

/** Why Share / % share is unavailable, phrased for a disabled control. */
export function shareLayoutUnavailableReason(
  series: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): string | null {
  const drawn = series.filter((s) => s.role !== "rollup");
  if (drawn.length === 0) return "Nothing to divide into shares";
  if (new Set(drawn.map((s) => s.unit)).size > 1)
    return "Shares need one unit across all series";
  if (new Set(drawn.map((s) => s.requestId)).size > 1)
    return "Shares need a single measure split into parts";
  if (!drawn.every((s) => s.additive))
    return "These values do not add up to a whole (averages or percentiles)";
  if (hasSignedValues(drawn, negativeKeys))
    return "Shares require nonnegative values. Some values are plotted below zero.";
  return null;
}

/**
 * Pick the layout PlotCanvas actually draws. Never draws dual axes for unlike
 * units (routes them to synced lanes unless explicit normalization or scatter
 * is requested), never stacks unlike units or independent requests on one axis,
 * and never draws non-additive or signed siblings as a donut or share whole.
 */
export function resolveEffectiveLayout(
  requested: PlotLayoutMode,
  series: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): EffectivePlotLayout {
  const drawn = series.filter((s) => s.role !== "rollup");
  if (drawn.length === 0) {
    return requested === "auto" ? "overlay" : requested;
  }
  const units = new Set(drawn.map((s) => s.unit));
  const requests = new Set(drawn.map((s) => s.requestId));
  const singleBreakdown = units.size === 1 && requests.size === 1;
  const hasBreakdown = drawn.some((s) => s.breakdownKey !== null);
  const additive = drawn.every((s) => s.additive);

  if (requested === "auto") {
    if (hasBreakdown && singleBreakdown) {
      return additive ? "breakdown" : "overlay";
    }
    if (
      units.size > 1 ||
      drawn.length >= 3 ||
      (hasBreakdown && !singleBreakdown)
    ) {
      return "lanes";
    }
    return "overlay";
  }

  if (requested === "donut") {
    if (canUseShareLayout(drawn, negativeKeys)) return "donut";
    if (!singleBreakdown) return "lanes";
    return additive ? "breakdown" : "overlay";
  }
  if (requested === "breakdown") {
    if (!singleBreakdown) return "lanes";
    // Stacking medians or averages invents a total; draw them side by side.
    if (drawn.length > 1 && !additive) return "overlay";
    return "breakdown";
  }
  if (requested === "overlay" && units.size > 1) return "lanes";
  if (requested === "scatter" && drawn.length < 2) return "overlay";
  return requested;
}

/** `12 nights`, `1 shipment`: the sample count in the series' own noun. */
export function formatSeriesSampleCount(
  s: Pick<PlotSeriesOut, "countNoun">,
  count: number,
): string {
  const [singular, plural] = s.countNoun;
  return `${formatCount(count)} ${count === 1 ? singular : plural}`;
}

export function hasAnyFiniteValue(series: readonly PlotSeriesOut[]): boolean {
  return series.some((s) =>
    s.values.some((v) => v !== null && v !== undefined && Number.isFinite(v)),
  );
}

/** An unresolved gap with something in it this window (worth reviewing). */
export function hasCurrentGapData(s: PlotSeriesOut): boolean {
  return (
    (s.count ?? 0) > 0 ||
    (s.total ?? 0) !== 0 ||
    s.values.some((v) => v !== null && v !== undefined && v !== 0)
  );
}

/** Units whose axis should hug the data rather than start at zero. */
export function usesScaledYAxis(unit: PlotSeriesOut["unit"]): boolean {
  return (
    unit === "pounds" ||
    unit === "kilograms" ||
    unit === "bpm" ||
    unit === "ms" ||
    unit === "bmi" ||
    unit === "percent"
  );
}

function sumCompareValues(
  plotted: readonly PlotSeriesOut[],
  bucketCount: number,
): (number | null)[] {
  return Array.from({ length: bucketCount }, (_, bi) => {
    let sum = 0;
    let hasAny = false;
    for (const s of plotted) {
      const val = s.compareValues?.[bi];
      if (val !== null && val !== undefined && Number.isFinite(val)) {
        sum += val;
        hasAny = true;
      }
    }
    return hasAny ? sum : null;
  });
}

/**
 * Overlay totals for a breakdown stack in amount mode: the dashed prior-period
 * total (the rollup's compare values, else the sum of the drawn siblings) and
 * the solid net line when credits push net below the stack top.
 */
export function resolveBreakdownTotals(input: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  rollup: PlotSeriesOut | null;
  layout: EffectivePlotLayout;
  breakdownMode: "amount" | "percent" | "trends";
  hideRemainder: boolean;
  showNetLine: boolean;
  negativeKeys: ReadonlySet<string>;
}): {
  compareTotal: (number | null)[] | null;
  netTotal: (number | null)[] | null;
} {
  const { data, plotted, rollup, negativeKeys } = input;
  if (input.layout !== "breakdown" || input.breakdownMode !== "amount") {
    return { compareTotal: null, netTotal: null };
  }
  const bucketCount = data.buckets.length;
  const isNegated = (s: PlotSeriesOut) =>
    s.breakdownKey !== null && negativeKeys.has(s.breakdownKey);

  let compareTotal: (number | null)[] | null = null;
  const included = plotted.filter((s) => !isNegated(s));
  if (
    rollup?.compareValues?.length === bucketCount &&
    negativeKeys.size === 0 &&
    !input.hideRemainder
  ) {
    compareTotal = [...rollup.compareValues];
  } else if (
    !input.hideRemainder &&
    data.compare !== "none" &&
    included.some((s) => s.compareValues?.length === bucketCount)
  ) {
    compareTotal = sumCompareValues(included, bucketCount);
  }

  const diverges =
    input.showNetLine &&
    plotted.some(
      (s) => !isNegated(s) && s.values.some((v) => v !== null && v < 0),
    );
  let netTotal: (number | null)[] | null = null;
  if (diverges) {
    netTotal =
      rollup &&
      negativeKeys.size === 0 &&
      !input.hideRemainder &&
      rollup.values.length === bucketCount
        ? [...rollup.values]
        : data.buckets.map((_, bi) =>
            plotted.reduce(
              (sum, s) => (isNegated(s) ? sum : sum + (s.values[bi] ?? 0)),
              0,
            ),
          );
  }
  return { compareTotal, netTotal };
}

/** Count positive contributing series for donut/share emptiness checks. */
export function summarizeDonut(
  layout: EffectivePlotLayout,
  plotted: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): { positiveCount: number } {
  if (layout !== "donut") return { positiveCount: 0 };
  return { positiveCount: positiveShareSeries(plotted, negativeKeys).length };
}

/** What an ECharts click hit: a plotted series (with optional bucket index). */
export function resolvePlotClick(
  event: {
    seriesId?: string;
    dataIndex?: number;
    data?: unknown;
  },
  layout: EffectivePlotLayout,
  seriesById: ReadonlyMap<string, PlotSeriesOut>,
): {
  kind: "series";
  series: PlotSeriesOut;
  bucketIndex: number | null;
} | null {
  if (isAuxSeriesId(event.seriesId)) return null;
  if (layout === "donut") {
    const datum =
      typeof event.data === "object" && event.data !== null
        ? (event.data as { seriesId?: unknown })
        : null;
    const target =
      typeof datum?.seriesId === "string"
        ? seriesById.get(datum.seriesId)
        : undefined;
    return target
      ? { kind: "series", series: target, bucketIndex: null }
      : null;
  }
  const id = baseSeriesId(event.seriesId);
  const target = id ? seriesById.get(id) : undefined;
  return target
    ? {
        kind: "series",
        series: target,
        bucketIndex:
          typeof event.dataIndex === "number" ? event.dataIndex : null,
      }
    : null;
}

/** The rollup belonging to the drawn breakdown (one request), when sent. */
export function rollupForPlotted(
  plotted: readonly PlotSeriesOut[],
  rollups: readonly PlotSeriesOut[],
): PlotSeriesOut | null {
  const requestIds = new Set(plotted.map((s) => s.requestId));
  if (requestIds.size !== 1) return null;
  const [requestId] = requestIds;
  return rollups.find((s) => s.requestId === requestId) ?? null;
}

/**
 * ChartCard's total line: the server rollup when present, else the sum of
 * additive summed siblings (excluding `negativeKeys`); null when a sum would
 * be meaningless.
 */
export function resolveCardTotal(
  rollup: PlotSeriesOut | null,
  plotted: readonly PlotSeriesOut[],
  singleUnit: boolean,
  negativeKeys?: ReadonlySet<string>,
): number | null {
  const hasNegated = (negativeKeys?.size ?? 0) > 0;
  if (!hasNegated && rollup) return rollup.total;
  const included = singleUnit
    ? summablePlotSeries(plotted, negativeKeys)
    : null;
  return included
    ? sumTotals(included, (series) => series.total, hasNegated)
    : null;
}
