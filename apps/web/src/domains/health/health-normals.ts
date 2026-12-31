import type { PlotBucket } from "@cubby/schemas/plot";
import { HEALTH_NORMAL_DAYS } from "@cubby/schemas/values/client-constants";

/** Daily readings of the last `days` settled (non-partial) buckets, oldest first. */
function recentSettled(
  values: readonly (number | null)[],
  buckets: readonly PlotBucket[],
  days: number,
): number[] {
  const settled: (number | null)[] = [];
  for (let i = buckets.length - 1; i >= 0 && settled.length < days; i--) {
    if (buckets[i]?.isPartial) continue;
    settled.push(values[i] ?? null);
  }
  return settled
    .reverse()
    .filter((v): v is number => v != null && Number.isFinite(v));
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Linear-interpolated quantile of sorted values. */
function quantile(sorted: readonly number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/**
 * The last 7 settled days' mean against the last 30 settled days' mean. Only
 * for daily buckets, and only with at least 3 readings in the week and 10 in
 * the month; otherwise null rather than a thin comparison.
 */
export function weekVsMonth(
  values: readonly (number | null)[],
  buckets: readonly PlotBucket[],
): { week: number; month: number; delta: number } | null {
  if (buckets.length < HEALTH_NORMAL_DAYS) return null;
  const week = recentSettled(values, buckets, 7);
  const month = recentSettled(values, buckets, HEALTH_NORMAL_DAYS);
  if (week.length < 3 || month.length < 10) return null;
  const w = mean(week);
  const m = mean(month);
  return { week: w, month: m, delta: w - m };
}

/**
 * A personal normal from the last 30 settled daily readings: the full range,
 * the middle half (p25–p75), the median, and the latest reading. Null with
 * fewer than 10 readings.
 */
export function personalNormal(
  values: readonly (number | null)[],
  buckets: readonly PlotBucket[],
): {
  min: number;
  max: number;
  low: number;
  high: number;
  p50: number;
  latest: number;
  count: number;
} | null {
  if (buckets.length < HEALTH_NORMAL_DAYS) return null;
  const month = recentSettled(values, buckets, HEALTH_NORMAL_DAYS);
  if (month.length < 10) return null;
  const sorted = [...month].sort((a, b) => a - b);
  return {
    min: sorted[0]!,
    max: sorted.at(-1)!,
    low: quantile(sorted, 0.25),
    high: quantile(sorted, 0.75),
    p50: quantile(sorted, 0.5),
    latest: month.at(-1)!,
    count: month.length,
  };
}
