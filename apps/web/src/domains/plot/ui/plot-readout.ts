import type {
  PlotQueryOutput,
  PlotSeriesOut,
  PlotUnit,
} from "@cubby/schemas/plot";

type PlotBucketQuality =
  | "observed"
  | "missing"
  | "partial"
  | "estimated"
  | "projected";

interface PlotSeriesExclusion {
  reason: string;
  count: number;
}

/**
 * Forward-compatible per-bucket metadata contract defined in `coordination.md`.
 * Absent arrays mean unknown; callers must never synthesize per-bucket counts
 * from whole-window totals.
 */
interface PlotSeriesBucketMetaExt {
  sampleCounts?: readonly number[];
  eligibleCounts?: readonly number[];
  exclusions?: readonly PlotSeriesExclusion[];
  quality?: readonly PlotBucketQuality[];
}

export interface PlotBucketMetadata {
  sampleCount: number | null;
  eligibleCount: number | null;
  quality: PlotBucketQuality | null;
  exclusions: readonly PlotSeriesExclusion[];
}

/** Safely read optional per-bucket coverage/quality metadata from `series.meta`. */
export function readSeriesBucketMeta(
  series: Pick<PlotSeriesOut, "meta">,
  bucketIndex: number,
): PlotBucketMetadata {
  const ext: PlotSeriesBucketMetaExt | undefined = series.meta;
  if (!ext) {
    return {
      sampleCount: null,
      eligibleCount: null,
      quality: null,
      exclusions: [],
    };
  }
  const sample = ext.sampleCounts?.[bucketIndex];
  const eligible = ext.eligibleCounts?.[bucketIndex];
  const quality = ext.quality?.[bucketIndex] ?? null;
  return {
    sampleCount:
      typeof sample === "number" && Number.isFinite(sample) ? sample : null,
    eligibleCount:
      typeof eligible === "number" && Number.isFinite(eligible)
        ? eligible
        : null,
    quality,
    exclusions: ext.exclusions ?? [],
  };
}

/**
 * What a chart's live header reads: the server rollup, the sum of additive
 * summed siblings, or (when a sum would be meaningless) the first series.
 */
export interface PlotReadoutSource {
  kind: "rollup" | "sum" | "series";
  /** Shared aggregation for summed/series/rollup readouts (drives Window avg vs total). */
  aggregation?: PlotSeriesOut["aggregation"];
  unit: PlotUnit;
  /** The drawn series the figure belongs to; null for a sum. */
  series: PlotSeriesOut | null;
  /** Window figure: the rollup or series total, or the summed totals. */
  total: number | null;
  /** Same window in the compare range, when the response carries it. */
  compareTotal: number | null;
  /** Per-bucket figure, aligned with `data.buckets`. */
  values: readonly (number | null)[];
  /** Per-bucket comparison baseline, aligned with `data.buckets`, when present. */
  compareValues: readonly (number | null)[] | null;
}

function sumAt(series: readonly PlotSeriesOut[], index: number): number | null {
  let sum: number | null = null;
  for (const s of series) {
    const value = s.values[index];
    if (value == null || !Number.isFinite(value)) continue;
    sum = (sum ?? 0) + value;
  }
  return sum;
}

function sumCompareAt(
  series: readonly PlotSeriesOut[],
  index: number,
): number | null {
  let sum: number | null = null;
  for (const s of series) {
    const value = s.compareValues?.[index];
    if (value == null || !Number.isFinite(value)) continue;
    sum = (sum ?? 0) + value;
  }
  return sum;
}

export function sumTotals(
  series: readonly PlotSeriesOut[],
  pick: (s: PlotSeriesOut) => number | null,
  allowPartialNull = false,
): number | null {
  let sum: number | null = null;
  for (const s of series) {
    const value = pick(s);
    if (value == null || !Number.isFinite(value)) {
      if (allowPartialNull) continue;
      return null;
    }
    sum = (sum ?? 0) + value;
  }
  return sum;
}

/** Find additive siblings that describe one population and use the same aggregation. */
export function summablePlotSeries(
  plotted: readonly PlotSeriesOut[],
  negativeKeys?: ReadonlySet<string>,
): readonly PlotSeriesOut[] | null {
  const first = plotted[0];
  if (
    !first ||
    !plotted.every(
      (series) =>
        series.requestId === first.requestId && series.unit === first.unit,
    )
  )
    return null;

  const included = plotted.filter(
    (series) =>
      !(series.breakdownKey !== null && negativeKeys?.has(series.breakdownKey)),
  );
  const aggregation = included[0]?.aggregation;
  return (aggregation === "sum" ||
    (aggregation === "avg" && negativeKeys?.size)) &&
    included.every(
      (series) => series.additive && series.aggregation === aggregation,
    )
    ? included
    : null;
}

/**
 * Resolve the readout's figure. Series in `negativeKeys` (drawn below zero,
 * such as time awake) never join a sum. Returns null with nothing plotted.
 */
export function resolvePlotReadout({
  data,
  plotted,
  rollup,
  negativeKeys,
}: {
  data: PlotQueryOutput;
  plotted: readonly PlotSeriesOut[];
  rollup: PlotSeriesOut | null;
  negativeKeys?: ReadonlySet<string>;
}): PlotReadoutSource | null {
  const first = plotted[0];
  if (!first) return null;
  const hasNegated = (negativeKeys?.size ?? 0) > 0;
  if (!hasNegated && rollup && rollup.values.length === data.buckets.length) {
    return {
      kind: "rollup",
      aggregation: rollup.aggregation,
      unit: rollup.unit,
      series: rollup,
      total: rollup.total,
      compareTotal: data.compare === "none" ? null : rollup.compareTotal,
      values: rollup.values,
      compareValues: data.compare === "none" ? null : rollup.compareValues,
    };
  }
  const summed =
    plotted.length > 1 ? summablePlotSeries(plotted, negativeKeys) : null;
  if (summed) {
    const hasCompare =
      data.compare !== "none" &&
      summed.some((s) => s.compareValues?.length === data.buckets.length);
    return {
      kind: "sum",
      aggregation: summed[0]?.aggregation,
      unit: first.unit,
      series: null,
      total: sumTotals(summed, (s) => s.total, hasNegated),
      compareTotal:
        data.compare === "none"
          ? null
          : sumTotals(summed, (s) => s.compareTotal, hasNegated),
      values: data.buckets.map((_, index) => sumAt(summed, index)),
      compareValues: hasCompare
        ? data.buckets.map((_, index) => sumCompareAt(summed, index))
        : null,
    };
  }
  return {
    kind: "series",
    aggregation: first.aggregation,
    unit: first.unit,
    series: first,
    total: first.total,
    compareTotal: data.compare === "none" ? null : first.compareTotal,
    values: first.values,
    compareValues: data.compare === "none" ? null : first.compareValues,
  };
}

/** The nearest earlier bucket with a value, for "vs prior bucket" deltas. */
export function priorBucketValue(
  values: readonly (number | null)[],
  index: number,
): { index: number; value: number } | null {
  for (let at = index - 1; at >= 0; at--) {
    const value = values[at];
    if (value != null && Number.isFinite(value)) return { index: at, value };
  }
  return null;
}
