import type {
  PlotQueryOutput,
  PlotSeriesOut,
  PlotUnit,
} from "@cubby/schemas/plot";

/**
 * What a chart's live header reads: the server rollup, the sum of additive
 * summed siblings, or (when a sum would be meaningless) the first series.
 */
export interface PlotReadoutSource {
  kind: "rollup" | "sum" | "series";
  unit: PlotUnit;
  /** The drawn series the figure belongs to; null for a sum. */
  series: PlotSeriesOut | null;
  /** Window figure: the rollup or series total, or the summed totals. */
  total: number | null;
  /** Same window in the compare range, when the response carries it. */
  compareTotal: number | null;
  /** Per-bucket figure, aligned with `data.buckets`. */
  values: readonly (number | null)[];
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

function sumTotals(
  series: readonly PlotSeriesOut[],
  pick: (s: PlotSeriesOut) => number | null,
): number | null {
  let sum: number | null = null;
  for (const s of series) {
    const value = pick(s);
    if (value == null) return null;
    sum = (sum ?? 0) + value;
  }
  return sum;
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
  if (rollup && rollup.values.length === data.buckets.length) {
    return {
      kind: "rollup",
      unit: rollup.unit,
      series: rollup,
      total: rollup.total,
      compareTotal: data.compare === "none" ? null : rollup.compareTotal,
      values: rollup.values,
    };
  }
  const summed = plotted.filter(
    (s) => !(s.breakdownKey !== null && negativeKeys?.has(s.breakdownKey)),
  );
  const summable =
    plotted.length > 1 &&
    summed.length > 0 &&
    summed.every(
      (s) => s.additive && s.aggregation === "sum" && s.unit === first.unit,
    );
  if (summable) {
    return {
      kind: "sum",
      unit: first.unit,
      series: null,
      total: sumTotals(summed, (s) => s.total),
      compareTotal:
        data.compare === "none"
          ? null
          : sumTotals(summed, (s) => s.compareTotal),
      values: data.buckets.map((_, index) => sumAt(summed, index)),
    };
  }
  return {
    kind: "series",
    unit: first.unit,
    series: first,
    total: first.total,
    compareTotal: data.compare === "none" ? null : first.compareTotal,
    values: first.values,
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
