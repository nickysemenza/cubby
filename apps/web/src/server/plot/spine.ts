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

const MAX_BUCKETS: Record<PlotGranularity, number> = {
  day: 731,
  week: 260,
  month: 120,
};

/** Return ISO Monday `YYYY-MM-DD` for any civil date `YYYY-MM-DD`. */
export function weekStartPlainDate(plainDate: string): string {
  const [y, m, d] = plainDate.split("-").map(Number);
  const utc = new Date(Date.UTC(y!, m! - 1, d!));
  // getUTCDay(): Sun=0, Mon=1, ..., Sat=6 -> offset back to Monday
  const offset = (utc.getUTCDay() + 6) % 7;
  return shiftPlainDate(plainDate, -offset);
}

/** Return `YYYY-MM-DD` of the last day of the month for `YYYY-MM`. */
export function monthEndPlainDate(monthKey: string): string {
  return format(endOfMonth(parseISO(`${monthKey}-01`)), "yyyy-MM-dd");
}

/** Advance a `YYYY-MM` month key by `deltaMonths`. */
export function shiftMonthKey(monthKey: string, deltaMonths: number): string {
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
}

/**
 * Single canonical household-timezone bucket spine replacing duplicate date
 * bucketing loops across domains. Marks the active incomplete bucket with
 * `isPartial: true`.
 */
export function buildTimeSpine(
  dateFrom: string,
  dateTo: string,
  granularity: PlotGranularity,
  today = householdLocalDate(),
): TimeSpine {
  const max = MAX_BUCKETS[granularity];
  const multiYear = dateFrom.slice(0, 4) !== dateTo.slice(0, 4);
  const buckets: PlotBucket[] = [];
  const indexByKey = new Map<string, number>();
  let truncated = false;

  if (granularity === "day") {
    for (let day = dateFrom; day <= dateTo; day = shiftPlainDate(day, 1)) {
      if (buckets.length >= max) {
        truncated = true;
        break;
      }
      indexByKey.set(day, buckets.length);
      buckets.push({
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
    for (let w = firstWeek; w <= lastWeek; w = shiftPlainDate(w, 7)) {
      if (buckets.length >= max) {
        truncated = true;
        break;
      }
      const end = shiftPlainDate(w, 6);
      indexByKey.set(w, buckets.length);
      buckets.push({
        key: w,
        label: formatBucketLabel(w, "week", multiYear),
        start: w,
        end,
        isPartial: w <= today && today < end,
      });
    }
  } else {
    const firstMonth = dateFrom.slice(0, 7);
    const lastMonth = dateTo.slice(0, 7);
    for (let m = firstMonth; m <= lastMonth; m = shiftMonthKey(m, 1)) {
      if (buckets.length >= max) {
        truncated = true;
        break;
      }
      const start = `${m}-01`;
      const end = monthEndPlainDate(m);
      indexByKey.set(m, buckets.length);
      buckets.push({
        key: m,
        label: formatBucketLabel(m, "month", multiYear),
        start,
        end,
        isPartial: start <= today && today < end,
      });
    }
  }

  return { buckets, indexByKey, truncated };
}

/** Compute the comparison window for `previous_period` or `prior_year`. */
export function computeCompareRange(
  dateFrom: string,
  dateTo: string,
  compare: PlotCompareMode,
): { dateFrom: string; dateTo: string } | null {
  if (compare === "none") return null;
  if (compare === "previous_period") {
    const spanDays = plainDateDaysBetween(dateFrom, dateTo) + 1;
    return {
      dateFrom: shiftPlainDate(dateFrom, -spanDays),
      dateTo: shiftPlainDate(dateFrom, -1),
    };
  }
  // prior_year: shift calendar year by -1, clamping Feb 29 -> Feb 28
  const shiftYear = (plain: string) => {
    const [y, m, d] = plain.split("-").map(Number);
    const prevY = y! - 1;
    const prevMonth = `${String(prevY).padStart(4, "0")}-${String(m!).padStart(2, "0")}`;
    const maxDay = Number(monthEndPlainDate(prevMonth).slice(8, 10));
    const clampedD = Math.min(d!, maxDay);
    return `${prevMonth}-${String(clampedD).padStart(2, "0")}`;
  };
  return {
    dateFrom: shiftYear(dateFrom),
    dateTo: shiftYear(dateTo),
  };
}
