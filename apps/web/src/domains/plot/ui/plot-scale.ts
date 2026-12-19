import type {
  PlotMetricId,
  PlotSeriesOut,
  PlotUnit,
} from "@cubby/schemas/plot";
import { z } from "zod";

import { usesScaledYAxis } from "./plot-layout";
import { quantileSorted } from "./plot-statistics";

export const plotScaleModeSchema = z.enum([
  "auto",
  "linear",
  "zero",
  "log",
  "focus",
]);
export type PlotScaleMode = z.infer<typeof plotScaleModeSchema>;

export const plotGapModeSchema = z.enum(["open", "bridge_single"]);
export type PlotGapMode = z.infer<typeof plotGapModeSchema>;

export interface SingleInternalGap {
  gapIndex: number;
  prevIndex: number;
  prevValue: number;
  nextIndex: number;
  nextValue: number;
}

interface FocusOutOfBoundsPoint {
  seriesId: string;
  seriesLabel: string;
  bucketIndex: number;
  value: number;
  side: "above" | "below";
}

export interface FocusBounds {
  min: number;
  max: number;
  belowCount: number;
  aboveCount: number;
  outOfBoundsCount: number;
  outOfBoundsPoints: FocusOutOfBoundsPoint[];
}

export interface ResolvedYAxisScale {
  requestedMode: PlotScaleMode;
  effectiveMode: PlotScaleMode;
  yAxisType: "value" | "log";
  scale: boolean;
  min?: number;
  max?: number;
  focusInfo: FocusBounds | null;
  fallbackReason: string | null;
}

function isFiniteValue(v: number | null | undefined): v is number {
  return v !== null && v !== undefined && Number.isFinite(v);
}

/**
 * Series that are already modeled trend outputs (e.g. exponential trend weight)
 * should not be double-smoothed with another rolling mean.
 */
export function isModeledTrendMetric(metric: PlotMetricId): boolean {
  return metric === "coaching.trend_weight";
}

/**
 * Continuous physiological and state metrics where a single internal missing
 * bucket can optionally be bridged by a short dashed connector.
 * Discrete event counts, nightly/daily logs, and event-cohort percentiles
 * (e.g. shipment delivery percentiles) are explicitly excluded.
 */
const CONTINUOUS_GAP_BRIDGE_METRICS: ReadonlySet<PlotMetricId> = new Set([
  "coaching.scale_weight",
  "coaching.trend_weight",
  "coaching.expenditure",
  "health.resting_hr",
  "health.hrv",
  "health.body_fat",
]);

function isContinuousGapBridgeMetric(metric: PlotMetricId): boolean {
  return CONTINUOUS_GAP_BRIDGE_METRICS.has(metric);
}

/**
 * Only non-bar, non-additive, average-aggregated series with `missingPolicy: "gap"`
 * and explicit continuous-series capability are eligible for optional
 * single-bucket dashed gap connectors.
 */
export function isGapBridgeEligible(
  series: Pick<
    PlotSeriesOut,
    "metric" | "missingPolicy" | "additive" | "aggregation"
  >,
  useBar: boolean,
): boolean {
  return (
    !useBar &&
    series.missingPolicy === "gap" &&
    !series.additive &&
    series.aggregation === "avg" &&
    isContinuousGapBridgeMetric(series.metric)
  );
}

/**
 * Locate isolated single-bucket internal gaps (`[vPrev, null, vNext]`).
 * Multi-bucket outages and leading/trailing missing spans are never bridged.
 */
export function findSingleInternalGaps(
  values: readonly (number | null)[],
): SingleInternalGap[] {
  const gaps: SingleInternalGap[] = [];
  for (let i = 1; i < values.length - 1; i++) {
    if (isFiniteValue(values[i])) continue;
    const prev = values[i - 1];
    const next = values[i + 1];
    if (isFiniteValue(prev) && isFiniteValue(next)) {
      gaps.push({
        gapIndex: i,
        prevIndex: i - 1,
        prevValue: prev,
        nextIndex: i + 1,
        nextValue: next,
      });
    }
  }
  return gaps;
}

/**
 * True when an observed reading has no finite immediate neighbor, so a line
 * chart would otherwise hide it unless given a lone-point marker.
 */
export function isLonePoint(
  values: readonly (number | null)[],
  index: number,
): boolean {
  if (!isFiniteValue(values[index])) return false;
  const hasPrev = index > 0 && isFiniteValue(values[index - 1]);
  const hasNext = index + 1 < values.length && isFiniteValue(values[index + 1]);
  return !hasPrev && !hasNext;
}

/** ECharts skips every line symbol when showSymbol is false, even item overrides.
 * Explicit marks preserve isolated readings without drawing a dot at each sample. */
export function isolatedReadingMarks(
  values: readonly (number | null)[],
  color: string,
  opacity = 1,
  extremes?: { data: readonly { coord: number[] }[] },
) {
  const clipped = new Set(extremes?.data.map((point) => point.coord[0]));
  const data: object[] = [...(extremes?.data ?? [])];
  values.forEach((value, index) => {
    if (value === null || clipped.has(index) || !isLonePoint(values, index))
      return;
    data.push({
      coord: [index, value],
      value,
      symbol: "circle",
      symbolSize: 6,
      label: { show: false },
      itemStyle: { color, opacity },
    });
  });
  return data.length
    ? { silent: true, animation: false, ...extremes, data }
    : undefined;
}

/**
 * Positive-only log scale check. Never forces positive logs when values include
 * zero, negatives, or fewer than 2 distinct positive readings.
 */
export function resolveLogScaleEligibility(
  values: readonly (number | null)[],
): { eligible: boolean; reason: string | null } {
  const finite = values.filter(isFiniteValue);
  if (finite.length === 0) {
    return { eligible: false, reason: "Log scale needs positive values" };
  }
  if (finite.some((v) => v <= 0)) {
    return {
      eligible: false,
      reason:
        "Log scale requires strictly positive values (zero or negative present)",
    };
  }
  const distinct = new Set(finite);
  if (distinct.size < 2) {
    return {
      eligible: false,
      reason: "Log scale needs at least two distinct positive values",
    };
  }
  return { eligible: true, reason: null };
}

/**
 * Compute an explicit focus range (Tukey 1.5×IQR fence padded by 10% of IQR,
 * clamped to actual extremes) when extreme outliers compress the main body of
 * a continuous series. Never clips bars.
 */
export function resolveFocusBounds(
  seriesList: readonly Pick<PlotSeriesOut, "id" | "label" | "values">[],
  options?: { barsPresent?: boolean },
): { eligible: boolean; bounds: FocusBounds | null; reason: string | null } {
  if (options?.barsPresent) {
    return {
      eligible: false,
      bounds: null,
      reason: "Focus view is unavailable on bar charts to avoid clipped bars",
    };
  }
  const allFinite: number[] = [];
  for (const s of seriesList) {
    for (const v of s.values) {
      if (isFiniteValue(v)) allFinite.push(v);
    }
  }
  if (allFinite.length < 5) {
    return {
      eligible: false,
      bounds: null,
      reason: "Focus view needs at least 5 observations",
    };
  }
  const sorted = [...allFinite].sort((a, b) => a - b);
  const dataMin = sorted[0]!;
  const dataMax = sorted[sorted.length - 1]!;
  const q1 = quantileSorted(sorted, 0.25);
  const q3 = quantileSorted(sorted, 0.75);
  const iqr = q3 - q1;
  if (iqr <= 0) {
    return {
      eligible: false,
      bounds: null,
      reason: "No spread available to focus on",
    };
  }

  const fenceLow = q1 - 1.5 * iqr;
  const fenceHigh = q3 + 1.5 * iqr;
  let hasFenceOutlier = false;
  let inlierMin = Infinity;
  let inlierMax = -Infinity;

  for (const s of seriesList) {
    for (const v of s.values) {
      if (!isFiniteValue(v)) continue;
      if (v < fenceLow || v > fenceHigh) {
        hasFenceOutlier = true;
      } else {
        if (v < inlierMin) inlierMin = v;
        if (v > inlierMax) inlierMax = v;
      }
    }
  }

  if (
    !hasFenceOutlier ||
    !Number.isFinite(inlierMin) ||
    !Number.isFinite(inlierMax)
  ) {
    return {
      eligible: false,
      bounds: null,
      reason: "No extreme outliers compress the current range",
    };
  }

  const pad = Math.max((inlierMax - inlierMin) * 0.1, iqr * 0.15);
  const rawMin = inlierMin - pad;
  const rawMax = inlierMax + pad;
  const precision = rawMax - rawMin >= 1 ? 100 : 10_000;
  const min = Math.max(dataMin, Math.round(rawMin * precision) / precision);
  const max = Math.min(dataMax, Math.round(rawMax * precision) / precision);

  // Count out-of-bounds points against the final [min, max] bounds so every
  // clipped extreme is accounted for and nothing inside [min, max] is miscounted.
  const outOfBoundsPoints: FocusOutOfBoundsPoint[] = [];
  let belowCount = 0;
  let aboveCount = 0;
  for (const s of seriesList) {
    for (let bi = 0; bi < s.values.length; bi++) {
      const v = s.values[bi];
      if (!isFiniteValue(v)) continue;
      if (v < min) {
        belowCount += 1;
        outOfBoundsPoints.push({
          seriesId: s.id,
          seriesLabel: s.label,
          bucketIndex: bi,
          value: v,
          side: "below",
        });
      } else if (v > max) {
        aboveCount += 1;
        outOfBoundsPoints.push({
          seriesId: s.id,
          seriesLabel: s.label,
          bucketIndex: bi,
          value: v,
          side: "above",
        });
      }
    }
  }

  const outOfBoundsCount = belowCount + aboveCount;
  if (outOfBoundsCount === 0 || min >= max) {
    return {
      eligible: false,
      bounds: null,
      reason: "No extreme outliers compress the current range",
    };
  }

  return {
    eligible: true,
    bounds: {
      min,
      max,
      belowCount,
      aboveCount,
      outOfBoundsCount,
      outOfBoundsPoints,
    },
    reason: null,
  };
}

/** Resolve Y-axis type, bounds, and any fallback reason for a requested scale mode. */
export function resolveYAxisScale(opts: {
  mode: PlotScaleMode;
  unit: PlotUnit;
  seriesList: readonly Pick<PlotSeriesOut, "id" | "label" | "values">[];
  barsPresent: boolean;
}): ResolvedYAxisScale {
  const { mode, unit, seriesList, barsPresent } = opts;
  const allValues = seriesList.flatMap((s) => s.values);

  if (mode === "zero") {
    return {
      requestedMode: mode,
      effectiveMode: "zero",
      yAxisType: "value",
      scale: false,
      focusInfo: null,
      fallbackReason: null,
    };
  }

  if (mode === "linear") {
    return {
      requestedMode: mode,
      effectiveMode: "linear",
      yAxisType: "value",
      scale: !barsPresent,
      focusInfo: null,
      fallbackReason: barsPresent
        ? "Bar charts stay zero-based to avoid misleading heights"
        : null,
    };
  }

  if (mode === "log") {
    const check = resolveLogScaleEligibility(allValues);
    if (check.eligible && !barsPresent) {
      return {
        requestedMode: mode,
        effectiveMode: "log",
        yAxisType: "log",
        scale: true,
        focusInfo: null,
        fallbackReason: null,
      };
    }
    return {
      requestedMode: mode,
      effectiveMode: "auto",
      yAxisType: "value",
      scale: !barsPresent && usesScaledYAxis(unit),
      focusInfo: null,
      fallbackReason: barsPresent
        ? "Log scale is unavailable on bar charts"
        : check.reason,
    };
  }

  if (mode === "focus") {
    const focus = resolveFocusBounds(seriesList, { barsPresent });
    if (focus.eligible && focus.bounds) {
      return {
        requestedMode: mode,
        effectiveMode: "focus",
        yAxisType: "value",
        scale: true,
        min: focus.bounds.min,
        max: focus.bounds.max,
        focusInfo: focus.bounds,
        fallbackReason: null,
      };
    }
    return {
      requestedMode: mode,
      effectiveMode: "auto",
      yAxisType: "value",
      scale: !barsPresent && usesScaledYAxis(unit),
      focusInfo: null,
      fallbackReason: focus.reason,
    };
  }

  return {
    requestedMode: "auto",
    effectiveMode: "auto",
    yAxisType: "value",
    scale: !barsPresent && usesScaledYAxis(unit),
    focusInfo: null,
    fallbackReason: null,
  };
}
