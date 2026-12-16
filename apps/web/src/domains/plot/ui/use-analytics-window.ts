import type { PlotGranularity } from "@cubby/schemas/plot";
import { useState } from "react";

import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";

import { ALL_TIME_LOOKBACK_DAYS, ALL_TIME_SEARCH_VALUE } from "./plot-format";

/** The one range preset roster every analytics hub offers. */
export const ANALYTICS_RANGE_PRESETS = [
  { id: "30d", label: "30D", days: 30 },
  { id: "90d", label: "90D", days: 90 },
  { id: "6m", label: "6M", days: 180 },
  { id: "ytd", label: "YTD", days: null },
  { id: "1y", label: "1Y", days: 365 },
  { id: "all", label: "All", days: null },
] as const;

export type AnalyticsRangeId = (typeof ANALYTICS_RANGE_PRESETS)[number]["id"];

/** A window as stored in a URL or local state: `from` may be `"all"`. */
export interface AnalyticsWindowValue {
  from?: string;
  to?: string;
}

export interface ResolvedAnalyticsWindow {
  today: string;
  /** Matched preset id, or `""` for a custom span. */
  range: AnalyticsRangeId | "";
  isAllTime: boolean;
  dateFrom: string;
  dateTo: string;
  /** Inclusive calendar days covered (`All` reports the full lookback). */
  spanDays: number;
}

function startOfYear(today: string): string {
  return `${today.slice(0, 4)}-01-01`;
}

function daysBetweenInclusive(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  const diff =
    (Date.UTC(ty!, tm! - 1, td!) - Date.UTC(fy!, fm! - 1, fd!)) / 86_400_000;
  return Math.max(1, Math.round(diff) + 1);
}

/** The stored `from` value a preset writes (`"all"` for All time). */
function analyticsRangeFrom(
  range: AnalyticsRangeId,
  today = householdLocalDate(),
): string {
  const preset = ANALYTICS_RANGE_PRESETS.find((r) => r.id === range);
  if (!preset || preset.id === "all") return ALL_TIME_SEARCH_VALUE;
  if (preset.id === "ytd") return startOfYear(today);
  return householdDaysAgo(preset.days - 1);
}

/** Which preset (if any) a stored window matches; custom spans return `""`. */
export function matchAnalyticsRange(
  value: AnalyticsWindowValue,
  today = householdLocalDate(),
): AnalyticsRangeId | "" {
  if (value.from === ALL_TIME_SEARCH_VALUE) {
    return !value.to || value.to === today ? "all" : "";
  }
  if (value.to && value.to !== today) return "";
  for (const preset of ANALYTICS_RANGE_PRESETS) {
    if (preset.id === "all") continue;
    if (value.from === analyticsRangeFrom(preset.id, today)) return preset.id;
  }
  return "";
}

/**
 * Resolve a stored window into concrete query dates. `fallback` applies when
 * nothing is stored: a preset id, or a day count (Explore presets carry their
 * own `defaultDays`).
 */
export function resolveAnalyticsWindow(
  value: AnalyticsWindowValue,
  fallback: AnalyticsRangeId | { days: number },
  today = householdLocalDate(),
): ResolvedAnalyticsWindow {
  const storedFrom =
    value.from ??
    (typeof fallback === "string"
      ? analyticsRangeFrom(fallback, today)
      : householdDaysAgo(fallback.days - 1));
  const isAllTime = storedFrom === ALL_TIME_SEARCH_VALUE;
  const dateTo = value.to ?? today;
  const dateFrom = isAllTime
    ? householdDaysAgo(ALL_TIME_LOOKBACK_DAYS)
    : storedFrom;
  return {
    today,
    range: matchAnalyticsRange({ from: storedFrom, to: value.to }, today),
    isAllTime,
    dateFrom,
    dateTo,
    spanDays: daysBetweenInclusive(dateFrom, dateTo),
  };
}

/** Readable buckets for a span: days up to ~6 weeks, weeks to ~4 months, then months. */
export function suggestAnalyticsGranularity(spanDays: number): PlotGranularity {
  if (spanDays <= 45) return "day";
  if (spanDays <= 120) return "week";
  return "month";
}

export interface AnalyticsWindow extends ResolvedAnalyticsWindow {
  /** The stored `from` (`"all"` kept), for URLs and Explore deep links. */
  storedFrom: string;
  /** Suggested bucket size for the current span. */
  granularity: PlotGranularity;
  setRange: (range: AnalyticsRangeId) => void;
  setFrom: (date: string) => void;
  setTo: (date: string) => void;
}

/**
 * Shared analytics window: range presets (`30D · 90D · 6M · YTD · 1Y · All`),
 * custom from/to, and a suggested granularity. Controlled when `onChange` is
 * given (URL-backed hubs such as Explore and Spending); otherwise it keeps the
 * window in local state.
 */
export function useAnalyticsWindow({
  value: controlledValue,
  onChange,
  defaultRange,
  fallbackDays,
  granularityFor = suggestAnalyticsGranularity,
}: {
  value?: AnalyticsWindowValue;
  onChange?: (next: AnalyticsWindowValue, range: AnalyticsRangeId | "") => void;
  defaultRange: AnalyticsRangeId;
  /** Overrides `defaultRange` when nothing is stored (Explore preset days). */
  fallbackDays?: number;
  granularityFor?: (
    spanDays: number,
    range: AnalyticsRangeId | "",
  ) => PlotGranularity;
}): AnalyticsWindow {
  const [localValue, setLocalValue] = useState<AnalyticsWindowValue>({});
  const value = onChange ? (controlledValue ?? {}) : localValue;
  const today = householdLocalDate();
  const resolved = resolveAnalyticsWindow(
    value,
    fallbackDays !== undefined ? { days: fallbackDays } : defaultRange,
    today,
  );
  const storedFrom = resolved.isAllTime
    ? ALL_TIME_SEARCH_VALUE
    : resolved.dateFrom;

  const commit = (next: AnalyticsWindowValue) => {
    const range = matchAnalyticsRange(next, today);
    if (onChange) onChange(next, range);
    else setLocalValue(next);
  };

  return {
    ...resolved,
    storedFrom,
    granularity: granularityFor(resolved.spanDays, resolved.range),
    setRange: (range) =>
      commit({
        from: analyticsRangeFrom(range, today),
        to: range === "all" ? undefined : today,
      }),
    setFrom: (date) => commit({ from: date, to: value.to ?? resolved.dateTo }),
    setTo: (date) => commit({ from: storedFrom, to: date }),
  };
}
