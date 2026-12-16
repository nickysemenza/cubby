import type { PlotGranularity } from "@cubby/schemas/plot";
import { z } from "zod";

export const plotTrendlineModeSchema = z.enum(["none", "rolling", "linear"]);
export type PlotTrendlineMode = z.infer<typeof plotTrendlineModeSchema>;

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
  const win = Math.max(1, Math.floor(windowSize));
  const required = Math.max(1, Math.min(minSamples, win));
  return values.map((_, i) => {
    const start = Math.max(0, i - win + 1);
    let sum = 0;
    let count = 0;
    for (let j = start; j <= i; j++) {
      const v = values[j];
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        sum += v;
        count += 1;
      }
    }
    if (count < required) return null;
    return Math.round((sum / count) * 100) / 100;
  });
}

/**
 * Ordinary least-squares linear trend across all finite `(index, value)` pairs,
 * evaluated from the first observed index to the last observed index.
 * Requires at least 3 finite readings.
 */
export function computeLinearTrend(
  values: readonly (number | null)[],
): Array<number | null> {
  const points: Array<[number, number]> = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      points.push([i, v]);
    }
  }
  if (points.length < 3) {
    return values.map(() => null);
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
  let num = 0;
  let den = 0;
  for (const [x, y] of points) {
    const dx = x - meanX;
    num += dx * (y - meanY);
    den += dx * dx;
  }
  if (den === 0) {
    return values.map(() => null);
  }
  const slope = num / den;
  const intercept = meanY - slope * meanX;
  const firstX = points[0]![0];
  const lastX = points[points.length - 1]![0];

  return values.map((_, i) => {
    if (i < firstX || i > lastX) return null;
    return Math.round((intercept + slope * i) * 100) / 100;
  });
}

export function buildTrendlineSeries(
  values: readonly (number | null)[],
  mode: PlotTrendlineMode,
  granularity: PlotGranularity,
): { values: Array<number | null>; label: string } | null {
  if (mode === "none") return null;
  if (mode === "linear") {
    const line = computeLinearTrend(values);
    if (!line.some((v) => v !== null)) return null;
    return { values: line, label: "Linear trend" };
  }
  const cfg = rollingWindowForGranularity(granularity, values.length);
  const rolled = computeRollingAverage(values, cfg.window, cfg.minSamples);
  if (!rolled.some((v) => v !== null)) return null;
  return { values: rolled, label: cfg.label };
}
