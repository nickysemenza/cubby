import type {
  PlotBucket,
  PlotCompareMode,
  PlotGranularity,
} from "@cubby/schemas/plot";
// oxlint-disable-next-line cubby/no-inline-display-format -- civil calendar math for bucket labels
import { endOfMonth, format, parseISO } from "date-fns";

import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";

import { round2 } from "./types";

const MAX_BUCKETS: Record<PlotGranularity, number> = {
  day: 1826,
  week: 520,
  month: 240,
};

/** Return ISO Monday `YYYY-MM-DD` for any civil date `YYYY-MM-DD`. */
export function weekStartPlainDate(plainDate: string): string {
  const [y, m, d] = plainDate.split("-").map(Number);
  const utc = new Date(Date.UTC(y!, m! - 1, d));
  // getUTCDay(): Sun=0, Mon=1, ..., Sat=6 -> offset back to Monday
  const offset = (utc.getUTCDay() + 6) % 7;
  return shiftPlainDate(plainDate, -offset);
}

/** Return `YYYY-MM-DD` of the last day of the month for `YYYY-MM`. */
function monthEndPlainDate(monthKey: string): string {
  return format(endOfMonth(parseISO(`${monthKey}-01`)), "yyyy-MM-dd");
}

/** Advance a `YYYY-MM` month key by `deltaMonths`. */
function shiftMonthKey(monthKey: string, deltaMonths: number): string {
  const [y, m] = monthKey.split("-").map(Number);
  const total = y! * 12 + (m! - 1) + deltaMonths;
  const nextY = Math.floor(total / 12);
  const nextM = ((total % 12) + 12) % 12;
  return `${String(nextY).padStart(4, "0")}-${String(nextM + 1).padStart(2, "0")}`;
}

/** Canonical bucket key for a civil date `YYYY-MM-DD` under a granularity. */
export function bucketKeyForDate(
  plainDate: string,
  granularity: PlotGranularity,
): string {
  if (granularity === "day") return plainDate;
  if (granularity === "week") return weekStartPlainDate(plainDate);
  return plainDate.slice(0, 7);
}

function formatBucketLabel(
  key: string,
  granularity: PlotGranularity,
  multiYear: boolean,
): string {
  if (granularity === "month") {
    const dt = parseISO(`${key}-01`);
    return format(dt, multiYear ? "MMM ''yy" : "MMM");
  }
  const dt = parseISO(key);
  return format(dt, multiYear ? "MMM d ''yy" : "MMM d");
}

export interface TimeSpine {
  buckets: PlotBucket[];
  indexByKey: Map<string, number>;
  truncated: boolean;
  /** Effective inclusive query bounds matching the returned buckets. */
  effectiveDateFrom: string;
  effectiveDateTo: string;
}

/**
 * Single canonical household-timezone bucket spine replacing duplicate date
 * bucketing loops across domains. Marks the active incomplete bucket with
 * `isPartial: true`. When a range exceeds `MAX_BUCKETS[granularity]`, keeps
 * the latest buckets and returns clamped `effectiveDateFrom`/`effectiveDateTo`.
 */
export function buildTimeSpine(
  dateFrom: string,
  dateTo: string,
  granularity: PlotGranularity,
  today = householdLocalDate(),
): TimeSpine {
  const max = MAX_BUCKETS[granularity];
  const allBuckets: PlotBucket[] = [];
  let truncated = false;

  if (granularity === "day") {
    const totalDays = plainDateDaysBetween(dateFrom, dateTo) + 1;
    let startDay = dateFrom;
    if (totalDays > max) {
      truncated = true;
      startDay = shiftPlainDate(dateTo, -(max - 1));
    }
    const multiYear = startDay.slice(0, 4) !== dateTo.slice(0, 4);
    for (let day = startDay; day <= dateTo; day = shiftPlainDate(day, 1)) {
      allBuckets.push({
        key: day,
        label: formatBucketLabel(day, "day", multiYear),
        start: day,
        end: day,
        isPartial: day === today,
      });
    }
  } else if (granularity === "week") {
    const firstWeek = weekStartPlainDate(dateFrom);
    const lastWeek = weekStartPlainDate(dateTo);
    const totalWeeks =
      Math.floor(plainDateDaysBetween(firstWeek, lastWeek) / 7) + 1;
    let startWeek = firstWeek;
    if (totalWeeks > max) {
      truncated = true;
      startWeek = shiftPlainDate(lastWeek, -(max - 1) * 7);
    }
    const multiYear = startWeek.slice(0, 4) !== dateTo.slice(0, 4);
    for (let w = startWeek; w <= lastWeek; w = shiftPlainDate(w, 7)) {
      const end = shiftPlainDate(w, 6);
      allBuckets.push({
        key: w,
        label: formatBucketLabel(w, "week", multiYear),
        start: w,
        end,
        isPartial: w <= today && today <= end,
      });
    }
  } else {
    const firstMonth = dateFrom.slice(0, 7);
    const lastMonth = dateTo.slice(0, 7);
    const [fy, fm] = firstMonth.split("-").map(Number);
    const [ly, lm] = lastMonth.split("-").map(Number);
    const totalMonths = ly! * 12 + lm! - (fy! * 12 + fm!) + 1;
    let startMonth = firstMonth;
    if (totalMonths > max) {
      truncated = true;
      startMonth = shiftMonthKey(lastMonth, -(max - 1));
    }
    const multiYear = startMonth.slice(0, 4) !== lastMonth.slice(0, 4);
    for (let m = startMonth; m <= lastMonth; m = shiftMonthKey(m, 1)) {
      const start = `${m}-01`;
      const end = monthEndPlainDate(m);
      allBuckets.push({
        key: m,
        label: formatBucketLabel(m, "month", multiYear),
        start,
        end,
        isPartial: start <= today && today <= end,
      });
    }
  }

  const indexByKey = new Map<string, number>();
  for (let i = 0; i < allBuckets.length; i++) {
    indexByKey.set(allBuckets[i]!.key, i);
  }

  const firstStart = allBuckets[0]?.start ?? dateFrom;
  const lastEnd = allBuckets.at(-1)?.end ?? dateTo;
  const effectiveDateFrom = firstStart > dateFrom ? firstStart : dateFrom;
  const effectiveDateTo = lastEnd < dateTo ? lastEnd : dateTo;

  return {
    buckets: allBuckets,
    indexByKey,
    truncated,
    effectiveDateFrom,
    effectiveDateTo,
  };
}

/** Aggregate populated days, keeping gaps and weighting the period by days. */
export function bucketDaily(
  dayMap: ReadonlyMap<string, number | null>,
  spine: TimeSpine,
  granularity: PlotGranularity,
  mode: "avg" | "sum",
  clamp = { dateFrom: spine.effectiveDateFrom, dateTo: spine.effectiveDateTo },
): {
  values: (number | null)[];
  sampleCount: number;
  sampleCounts: number[];
  total: number | null;
} {
  const sums = Array<number>(spine.buckets.length).fill(0);
  const counts = Array<number>(spine.buckets.length).fill(0);
  let sampleCount = 0;
  let periodSum = 0;
  for (const [day, value] of dayMap) {
    if (
      day < clamp.dateFrom ||
      day > clamp.dateTo ||
      value === null ||
      !Number.isFinite(value)
    )
      continue;
    const index = spine.indexByKey.get(bucketKeyForDate(day, granularity));
    if (index === undefined) continue;
    sums[index]! += value;
    counts[index]! += 1;
    sampleCount++;
    periodSum += value;
  }
  const aggregate = (sum: number, count: number) =>
    count === 0 ? null : round2(mode === "avg" ? sum / count : sum);
  return {
    values: sums.map((sum, index) => aggregate(sum, counts[index]!)),
    sampleCount,
    sampleCounts: counts,
    total: aggregate(periodSum, sampleCount),
  };
}

function shiftPlainDateByMonths(
  plain: string,
  deltaMonths: number,
  preserveMonthEnd: boolean,
): string {
  const monthKey = plain.slice(0, 7);
  const targetMonth = shiftMonthKey(monthKey, deltaMonths);
  const targetMonthEnd = monthEndPlainDate(targetMonth);
  if (preserveMonthEnd && plain === monthEndPlainDate(monthKey)) {
    return targetMonthEnd;
  }
  const day = Number(plain.slice(8, 10));
  const maxDay = Number(targetMonthEnd.slice(8, 10));
  const clamped = Math.min(day, maxDay);
  return `${targetMonth}-${String(clamped).padStart(2, "0")}`;
}

/**
 * Pair compare-spine bucket values onto the current spine only when both spines
 * have identical bucket counts; unequal rolling windows preserve full-period
 * `compareTotal` without padding missing buckets or clipping overlays.
 */
export function pairCompareValues<T>(
  compareValues: readonly T[],
  targetLength: number,
): T[] | null {
  return compareValues.length === targetLength ? [...compareValues] : null;
}

/**
 * Compute a comparison window for `previous_period` or `prior_year`.
 *
 * Whole-calendar-month and whole-ISO-week ranges shift by whole calendar units
 * so buckets pair 1:1. Rolling non-aligned ranges (e.g. trailing 90/180/365
 * days) shift by their exact inclusive civil day span so no gap opens between
 * the prior and current windows.
 */
export function computeCompareRange(
  dateFrom: string,
  dateTo: string,
  compare: PlotCompareMode,
  granularity: PlotGranularity = "day",
): { dateFrom: string; dateTo: string } | null {
  if (compare === "none") return null;

  if (compare === "previous_period") {
    if (granularity === "month") {
      const fromMonth = dateFrom.slice(0, 7);
      const toMonth = dateTo.slice(0, 7);
      const isWholeMonths =
        dateFrom === `${fromMonth}-01` && dateTo === monthEndPlainDate(toMonth);
      if (isWholeMonths) {
        const [fy, fm] = fromMonth.split("-").map(Number);
        const [ty, tm] = toMonth.split("-").map(Number);
        const monthSpan = ty! * 12 + tm! - (fy! * 12 + fm!) + 1;
        return {
          dateFrom: shiftPlainDateByMonths(dateFrom, -monthSpan, false),
          dateTo: shiftPlainDateByMonths(dateTo, -monthSpan, true),
        };
      }
    }
    if (granularity === "week") {
      const firstWeek = weekStartPlainDate(dateFrom);
      const nextDayAfterTo = shiftPlainDate(dateTo, 1);
      const isWholeWeeks =
        dateFrom === firstWeek &&
        nextDayAfterTo === weekStartPlainDate(nextDayAfterTo);
      if (isWholeWeeks) {
        const lastWeek = weekStartPlainDate(dateTo);
        const weekSpan =
          Math.floor(plainDateDaysBetween(firstWeek, lastWeek) / 7) + 1;
        const shiftDays = weekSpan * 7;
        return {
          dateFrom: shiftPlainDate(dateFrom, -shiftDays),
          dateTo: shiftPlainDate(dateTo, -shiftDays),
        };
      }
    }
    const spanDays = plainDateDaysBetween(dateFrom, dateTo) + 1;
    return {
      dateFrom: shiftPlainDate(dateFrom, -spanDays),
      dateTo: shiftPlainDate(dateFrom, -1),
    };
  }

  // prior_year: for week granularity shift by 52 whole ISO weeks (364 days)
  // so Monday-Sunday buckets stay 1:1; for month/day shift by -12 months.
  if (granularity === "week") {
    return {
      dateFrom: shiftPlainDate(dateFrom, -364),
      dateTo: shiftPlainDate(dateTo, -364),
    };
  }
  return {
    dateFrom: shiftPlainDateByMonths(dateFrom, -12, false),
    dateTo: shiftPlainDateByMonths(dateTo, -12, true),
  };
}
