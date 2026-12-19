import type { PlotGranularity } from "@cubby/schemas/plot";
import { z } from "zod";

export const plotTrendlineModeSchema = z.enum(["none", "rolling", "linear"]);
export type PlotTrendlineMode = z.infer<typeof plotTrendlineModeSchema>;

export interface RollingAverageDetail {
  values: Array<number | null>;
  /** Finite readings inside the trailing window for each bucket (0 when emitted null). */
  sampleCounts: number[];
  windowSize: number;
  requiredSamples: number;
}

export interface LinearTrendDetail {
  values: Array<number | null>;
  slopePerBucket: number;
  intercept: number;
  rSquared: number;
  sampleCount: number;
  firstIndex: number;
  lastIndex: number;
}

export interface BuiltTrendlineSeries {
  mode: Exclude<PlotTrendlineMode, "none">;
  values: Array<number | null>;
  label: string;
  /** Per-bucket window sample counts for rolling means. */
  sampleCounts?: number[];
  windowSize?: number;
  /** Time-trend regression summary for linear fits. */
  slopePerBucket?: number;
  intercept?: number;
  rSquared?: number;
  sampleCount?: number;
}

export function rollingWindowForGranularity(
  granularity: PlotGranularity,
  bucketCount: number,
): { window: number; minSamples: number; label: string } {
  if (granularity === "day") {
    if (bucketCount > 400) {
      return { window: 30, minSamples: 2, label: "30d avg" };
    }
    if (bucketCount >= 21) {
      return { window: 14, minSamples: 2, label: "14d avg" };
    }
    return { window: 7, minSamples: 2, label: "7d avg" };
  }
  if (granularity === "week") {
    return { window: 4, minSamples: 2, label: "4w avg" };
  }
  return { window: 3, minSamples: 2, label: "3m avg" };
}

/**
 * Gap-aware trailing rolling average with per-bucket window coverage.
 * When `requireCurrent` is true (default for chart overlays), a missing current
 * bucket emits `null` and trailing windows split at runs of `maxGapRun` or more
 * consecutive missing buckets so outages never bridge into a synthetic tail.
 */
export function computeRollingAverageDetailed(
  values: readonly (number | null)[],
  windowSize: number,
  minSamples = 2,
  options?: { requireCurrent?: boolean; maxGapRun?: number },
): RollingAverageDetail {
  const win = Math.max(1, Math.floor(windowSize));
  const required = Math.max(1, Math.min(minSamples, win));
  const requireCurrent = options?.requireCurrent ?? false;
  const maxGapRun = options?.maxGapRun ?? Math.max(2, Math.floor(win / 2));

  const out: Array<number | null> = [];
  const sampleCounts: number[] = [];

  for (let i = 0; i < values.length; i++) {
    const current = values[i];
    if (
      requireCurrent &&
      (current === null || current === undefined || !Number.isFinite(current))
    ) {
      out.push(null);
      sampleCounts.push(0);
      continue;
    }

    const start = Math.max(0, i - win + 1);
    let sum = 0;
    let count = 0;
    let gapRun = 0;
    for (let j = i; j >= start; j--) {
      const v = values[j];
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        gapRun = 0;
        sum += v;
        count += 1;
      } else {
        gapRun += 1;
        if (requireCurrent && gapRun >= maxGapRun) {
          break;
        }
      }
    }

    if (count < required) {
      out.push(null);
      sampleCounts.push(count);
    } else {
      out.push(Math.round((sum / count) * 100) / 100);
      sampleCounts.push(count);
    }
  }

  return {
    values: out,
    sampleCounts,
    windowSize: win,
    requiredSamples: required,
  };
}

/**
 * Gap-aware trailing rolling average. Averages all finite readings inside
 * `[max(0, i - window + 1), i]` and emits `null` whenever fewer than
 * `minSamples` readings fall in the window so multi-week outages stay blank
 * rather than fabricating a flat line.
 */
export function computeRollingAverage(
  values: readonly (number | null)[],
  windowSize: number,
  minSamples = 2,
): Array<number | null> {
  return computeRollingAverageDetailed(values, windowSize, minSamples, {
    requireCurrent: false,
  }).values;
}

/**
 * Ordinary least-squares linear time trend with slope per bucket, intercept,
 * and R², evaluated strictly between the first and last observed indices.
 * Suppresses undefined fits when fewer than 3 readings exist or values are constant.
 */
export function computeLinearTrendDetailed(
  values: readonly (number | null)[],
): LinearTrendDetail | null {
  const points: Array<[number, number]> = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      points.push([i, v]);
    }
  }
  if (points.length < 3) {
    return null;
  }
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  for (const [x, y] of points) {
    sumX += x;
    sumY += y;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (const [x, y] of points) {
    const dx = x - meanX;
    const dy = y - meanY;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) {
    return null;
  }
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  let ssRes = 0;
  for (const [x, y] of points) {
    const residual = y - (intercept + slope * x);
    ssRes += residual * residual;
  }
  const rSquared = Math.max(0, Math.min(1, 1 - ssRes / syy));
  const firstIndex = points[0]![0];
  const lastIndex = points[points.length - 1]![0];

  return {
    values: values.map((_, i) => {
      if (i < firstIndex || i > lastIndex) return null;
      return Math.round((intercept + slope * i) * 100) / 100;
    }),
    slopePerBucket: slope,
    intercept,
    rSquared,
    sampleCount: n,
    firstIndex,
    lastIndex,
  };
}

/**
 * Ordinary least-squares linear trend across all finite `(index, value)` pairs,
 * evaluated from the first observed index to the last observed index.
 * Requires at least 3 finite readings.
 */
export function computeLinearTrend(
  values: readonly (number | null)[],
): Array<number | null> {
  const detail = computeLinearTrendDetailed(values);
  return detail ? detail.values : values.map(() => null);
}

export function buildTrendlineSeries(
  values: readonly (number | null)[],
  mode: PlotTrendlineMode,
  granularity: PlotGranularity,
): BuiltTrendlineSeries | null {
  if (mode === "none") return null;
  if (mode === "linear") {
    const detail = computeLinearTrendDetailed(values);
    if (!detail || !detail.values.some((v) => v !== null)) return null;
    return {
      mode: "linear",
      values: detail.values,
      label: "Linear trend",
      slopePerBucket: detail.slopePerBucket,
      intercept: detail.intercept,
      rSquared: detail.rSquared,
      sampleCount: detail.sampleCount,
    };
  }
  const cfg = rollingWindowForGranularity(granularity, values.length);
  // Coarse buckets (month/week) break the rolling lookback at any empty bucket
  // so a fresh run never dips toward a stale reading across an empty month.
  // Daily windows tolerate brief skipped days up to half the rolling window.
  const maxGapRun =
    granularity === "day" ? Math.max(2, Math.floor(cfg.window / 2)) : 1;
  const rolled = computeRollingAverageDetailed(
    values,
    cfg.window,
    cfg.minSamples,
    { requireCurrent: true, maxGapRun },
  );
  if (!rolled.values.some((v) => v !== null)) return null;
  return {
    mode: "rolling",
    values: rolled.values,
    label: cfg.label,
    sampleCounts: rolled.sampleCounts,
    windowSize: rolled.windowSize,
  };
}
