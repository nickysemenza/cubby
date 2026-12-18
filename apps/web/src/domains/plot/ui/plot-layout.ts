import type {
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";

import { formatCount } from "~/lib/number-format";

export type EffectivePlotLayout = Exclude<PlotLayoutMode, "auto">;

/** Suffixes PlotCanvas appends to derived ECharts series (compare, trend, gap bridge). */
const AUX_SERIES_SUFFIX = /__(?:compare|trend|gap_bridge)$/;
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

/** True when any drawn series contains negative values/totals (or active negated keys). */
export function hasSignedValues(
  series: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): boolean {
  return series.some((s) => {
    if (s.role === "rollup") return false;
    const isNegated =
      s.breakdownKey !== null && Boolean(negativeKeys?.has(s.breakdownKey));
    if (isNegated) {
      return (
        (s.total !== null &&
          s.total !== undefined &&
          Number.isFinite(s.total) &&
          s.total !== 0) ||
        s.values.some(
          (v) => v !== null && v !== undefined && Number.isFinite(v) && v !== 0,
        )
      );
    }
    return (
      (s.total !== null &&
        s.total !== undefined &&
        Number.isFinite(s.total) &&
        s.total < 0) ||
      s.values.some(
        (v) => v !== null && v !== undefined && Number.isFinite(v) && v < 0,
      )
    );
  });
}

/**
 * Donut slices and 100% share bars only mean something when siblings add up
 * to a nonnegative whole: one request, one unit, every series flagged
 * `additive`, and no negative / negated contributions.
 */
export function canUseShareLayout(
  series: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): boolean {
  const drawn = series.filter((s) => s.role !== "rollup");
  if (drawn.length === 0) return false;
  const units = new Set(drawn.map((s) => s.unit));
  const requests = new Set(drawn.map((s) => s.requestId));
  return (
    units.size === 1 &&
    requests.size === 1 &&
    drawn.every((s) => s.additive) &&
    !hasSignedValues(drawn, negativeKeys)
  );
}

/** Why Donut / % share is unavailable, phrased for a disabled control. */
export function shareLayoutUnavailableReason(
  series: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): string | null {
  if (canUseShareLayout(series, negativeKeys)) return null;
  const drawn = series.filter((s) => s.role !== "rollup");
  if (drawn.length === 0) return "Nothing to divide into shares";
  if (new Set(drawn.map((s) => s.unit)).size > 1)
    return "Shares need one unit across all series";
  if (new Set(drawn.map((s) => s.requestId)).size > 1)
    return "Shares need a single measure split into parts";
  if (!drawn.every((s) => s.additive))
    return "These values do not add up to a whole (averages or percentiles)";
  if (hasSignedValues(drawn, negativeKeys))
    return "Shares require nonnegative values (credits or negative amounts present)";
  return "Shares are unavailable for these series";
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
    unit === "pounds" || unit === "kilograms" || unit === "bpm" || unit === "ms"
  );
}

export function pearsonCorrelation(
  xs: readonly (number | null)[],
  ys: readonly (number | null)[],
): number | null {
  const pairs: Array<[number, number]> = [];
  const len = Math.min(xs.length, ys.length);
  for (let i = 0; i < len; i++) {
    const x = xs[i];
    const y = ys[i];
    if (x !== null && x !== undefined && y !== null && y !== undefined) {
      pairs.push([x, y]);
    }
  }
  if (pairs.length < 3) return null;
  const n = pairs.length;
  const meanX = pairs.reduce((sum, p) => sum + p[0], 0) / n;
  const meanY = pairs.reduce((sum, p) => sum + p[1], 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (const [x, y] of pairs) {
    const dx = x - meanX;
    const dy = y - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  if (den === 0) return null;
  return num / den;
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

/** Donut slices draw positive totals only; negatives (and `negativeKeys`) are footnoted/excluded. */
export function summarizeDonut(
  layout: EffectivePlotLayout,
  plotted: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): { positiveCount: number; omittedNegativeSum: number } {
  if (layout !== "donut") return { positiveCount: 0, omittedNegativeSum: 0 };
  let positiveCount = 0;
  let omittedNegativeSum = 0;
  for (const s of plotted) {
    if (s.breakdownKey !== null && negativeKeys?.has(s.breakdownKey)) continue;
    const total = s.total ?? 0;
    if (total > 0) positiveCount += 1;
    else if (total < 0) omittedNegativeSum += total;
  }
  return { positiveCount, omittedNegativeSum };
}

/** What an ECharts click hit: a plotted series (with bucket) or a bare bucket. */
export function resolvePlotClick(
  event: {
    seriesId?: string;
    dataIndex?: number;
    data?: unknown;
  },
  layout: EffectivePlotLayout,
  seriesById: ReadonlyMap<string, PlotSeriesOut>,
):
  | { kind: "series"; series: PlotSeriesOut; bucketIndex: number | null }
  | { kind: "bucket"; bucketIndex: number }
  | null {
  if (isAuxSeriesId(event.seriesId)) return null;
  const datum =
    typeof event.data === "object" && event.data !== null
      ? (event.data as { seriesId?: unknown; bucketIndex?: unknown })
      : null;
  if (layout === "donut") {
    const target =
      typeof datum?.seriesId === "string"
        ? seriesById.get(datum.seriesId)
        : undefined;
    return target
      ? { kind: "series", series: target, bucketIndex: null }
      : null;
  }
  if (layout === "scatter") {
    const bucketIndex = Number(datum?.bucketIndex);
    return Number.isInteger(bucketIndex)
      ? { kind: "bucket", bucketIndex }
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
  if (!hasNegated && rollup?.total !== null && rollup?.total !== undefined) {
    return rollup.total;
  }
  const included = hasNegated
    ? plotted.filter(
        (s) => !(s.breakdownKey !== null && negativeKeys?.has(s.breakdownKey)),
      )
    : plotted;
  const summable =
    singleUnit &&
    included.length > 0 &&
    included.every((s) => s.additive) &&
    (included[0]?.aggregation === "sum" ||
      (hasNegated && included[0]?.aggregation === "avg"));
  return summable ? included.reduce((sum, s) => sum + (s.total ?? 0), 0) : null;
}
