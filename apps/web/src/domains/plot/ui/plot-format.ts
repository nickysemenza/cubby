import type {
  PlotCompareMode,
  PlotDrillTarget,
  PlotGranularity,
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesRequest,
  PlotUnit,
} from "@cubby/schemas/plot";
import type { QueryClient } from "@tanstack/react-query";

import { isBrowserRoutedEntity } from "~/entity/entities";
import { entityListHref } from "~/entity/entity-list-href";
import { PIVOT_VIEW_ID } from "~/entity/entity-list/list-grouping";
import { formatCalendarDay } from "~/lib/date-format";
import {
  formatCompactCurrency,
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";

import type { PlotTrendlineMode } from "./plot-trendline";

const fmtNum = (value: number, decimals = 0) => formatCount(value, decimals);

/** Format a duration in hours as human-readable `6h 43m` (or `43m` / `7h`). */
export function formatHoursMinutes(hours: number): string {
  const sign = hours < 0 ? "−" : "";
  const totalMinutes = Math.round(Math.abs(hours) * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${sign}${m}m`;
  if (m === 0) return `${sign}${h}h`;
  return `${sign}${h}h ${m}m`;
}

/** Format a civil date range cleanly ("Dec 17, 2025 – Dec 16, 2026" or "Nov 17 – Dec 16, 2026"). */
export function formatHumanDateRange(from: string, to: string): string {
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  const start = formatCalendarDay(from, sameYear ? "monthDay" : "dateShort");
  const end = formatCalendarDay(to, "dateShort");
  return `${start} – ${end}`;
}

/** Short display unit label for metric pickers and badges (never raw enum keys). */
export function plotUnitLabel(unit: PlotUnit): string {
  switch (unit) {
    case "currency_cents":
    case "usd":
      return "$";
    case "count":
      return "count";
    case "days":
      return "days";
    case "hours":
      return "h";
    case "minutes":
      return "min";
    case "kcal":
      return "kcal";
    case "pounds":
      return "lb";
    case "kilograms":
      return "kg";
    case "grams":
      return "g";
    case "bpm":
      return "bpm";
    case "ms":
      return "ms";
    case "steps":
      return "steps";
    case "percent":
      return "%";
    case "bmi":
      return "kg/m²";
    case "kilowatt_hours":
      return "kWh";
    case "therms":
      return "therms";
    case "gallons":
      return "gal";
    case "points":
      return "points";
  }
}

/** Format a plot value in its canonical unit for tooltips, tables, and KPI headers. */
export function formatPlotValue(
  value: number | null | undefined,
  unit: PlotUnit,
  compact = false,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  switch (unit) {
    case "currency_cents": {
      const dollars = value / 100;
      return compact ? formatCompactCurrency(dollars) : formatCurrency(dollars);
    }
    case "usd": {
      if (Math.abs(value) > 0 && Math.abs(value) < 0.01) {
        return formatCurrency(value, 4, {
          fixedCents: false,
          minimumFractionDigits: 4,
        });
      }
      return compact ? formatCompactCurrency(value) : formatCurrency(value);
    }
    case "count":
      return formatCount(Math.round(value));
    case "steps":
      return compact
        ? `${fmtNum(value, 0)} steps`
        : `${formatCount(Math.round(value))} steps`;
    case "points":
      return `${formatCount(Math.round(value))} ${value === 1 ? "point" : "points"}`;
    case "days":
      return `${fmtNum(value, 1)} ${value === 1 ? "day" : "days"}`;
    case "hours":
      return formatHoursMinutes(value);
    case "minutes":
      return Math.abs(value) >= 60
        ? formatHoursMinutes(value / 60)
        : `${formatCount(Math.round(value))}m`;
    case "kcal":
      return `${formatCount(Math.round(value))} kcal`;
    case "pounds":
      return `${fmtNum(value, 1)} lb`;
    case "kilograms":
      return `${fmtNum(value, 1)} kg`;
    case "grams":
      return `${fmtNum(value, 0)} g`;
    case "bpm":
      return `${fmtNum(value, 0)} bpm`;
    case "ms":
      return `${fmtNum(value, 0)} ms`;
    case "percent":
      return formatPercent(value / 100, { maximumFractionDigits: 1 });
    case "bmi":
      return fmtNum(value, 1);
    case "kilowatt_hours":
      return `${fmtNum(value, 1)} kWh`;
    case "therms":
      return `${fmtNum(value, 1)} therms`;
    case "gallons":
      return `${formatCount(Math.round(value))} gal`;
  }
}

/** Compact Y-axis tick formatter (short strings that fit axis gutters cleanly). */
export function formatPlotAxisTick(value: number, unit: PlotUnit): string {
  if (!Number.isFinite(value)) return "";
  switch (unit) {
    case "currency_cents":
      return formatCompactCurrency(value / 100);
    case "usd":
      return formatCompactCurrency(value);
    case "days":
      return `${fmtNum(value, 1)}d`;
    case "hours":
      return Number.isInteger(value)
        ? `${fmtNum(value, 0)}h`
        : `${fmtNum(value, 1)}h`;
    case "minutes":
      return `${fmtNum(value, 0)}m`;
    case "kcal":
      return fmtNum(value, 0);
    case "pounds":
    case "kilograms":
      return fmtNum(value, 1);
    case "grams":
      return `${fmtNum(value, 0)}g`;
    case "bpm":
      return fmtNum(value, 0);
    case "ms":
      return fmtNum(value, 0);
    case "steps":
    case "points":
      return Math.abs(value) >= 1000
        ? `${fmtNum(value / 1000, 1)}k`
        : fmtNum(value, 0);
    case "percent":
      return `${fmtNum(value, 0)}%`;
    case "bmi":
      return fmtNum(value, 1);
    case "kilowatt_hours":
    case "therms":
      return fmtNum(value, 1);
    case "gallons":
      return formatCount(Math.round(value));
    case "count":
      return formatCount(Math.round(value));
  }
}

export function formatPlotDelta(
  current: number | null,
  previous: number | null,
  unit: PlotUnit,
): {
  text: string;
  pctText: string | null;
  direction: "up" | "down" | "flat";
} | null {
  if (
    current === null ||
    previous === null ||
    !Number.isFinite(current) ||
    !Number.isFinite(previous)
  ) {
    return null;
  }
  const diff = current - previous;
  const direction = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
  const sign = diff > 0 ? "+" : diff < 0 ? "−" : "";
  const absText = formatPlotValue(Math.abs(diff), unit, true);
  const pct =
    previous !== 0
      ? Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10
      : null;
  const pctText =
    pct === null ? null : `${pct > 0 ? "+" : ""}${fmtNum(pct, 1)}%`;
  return {
    text: `${sign}${absText}`,
    pctText,
    direction,
  };
}

function escapeCsvCell(raw: string): string {
  // Neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, tab, CR) on
  // imported vendor/category text so CSV exports cannot trigger formula injection.
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (
    safe.includes(",") ||
    safe.includes('"') ||
    safe.includes("\n") ||
    safe.includes("\r")
  ) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/** Column unit for CSV headers; matches how the cells are written. */
export function plotCsvUnitLabel(unit: PlotUnit): string {
  // Cents are exported as dollars (`12.34`), so the header names dollars.
  if (unit === "currency_cents" || unit === "usd") return "USD";
  if (unit === "count") return "count";
  return plotUnitLabel(unit);
}

/** Export any `PlotQueryOutput` to a RFC-4180 CSV download in the browser. */
export function downloadPlotCsv(
  data: PlotQueryOutput,
  filename = "cubby-plot.csv",
) {
  const header = [
    "bucket",
    "start",
    "end",
    ...data.series.map((s) => `${s.label} (${plotCsvUnitLabel(s.unit)})`),
  ];
  const rows = data.buckets.map((bucket, idx) => [
    bucket.key,
    bucket.start,
    bucket.end,
    ...data.series.map((s) => {
      const val = s.values[idx];
      if (val === null || val === undefined) return "";
      // oxlint-disable-next-line cubby/no-raw-to-fixed -- machine-readable CSV export decimal
      if (s.unit === "currency_cents") return (val / 100).toFixed(2);
      return String(val);
    }),
  ]);
  const csv = [header, ...rows]
    .map((line) => line.map(escapeCsvCell).join(","))
    .join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  // Delay revocation slightly so Safari/Firefox can start reading the blob URL.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** URL search token for "All time" presets across analytics hubs. */
export { ALL_TIME_SEARCH_VALUE } from "./plot-window";
/** Lookback days for "All time" queries (~20 years; stays within 240 monthly buckets). */
export const ALL_TIME_LOOKBACK_DAYS = 7270;

/** Encode compact URL search parameters for `/explore` deep-links. */
export function buildExploreSearch(params: {
  preset?: string;
  from?: string;
  to?: string;
  granularity?: PlotGranularity;
  compare?: PlotCompareMode;
  layout?: PlotLayoutMode;
  trendline?: PlotTrendlineMode;
  series?: readonly PlotSeriesRequest[];
}): Record<string, string | undefined> {
  return {
    preset: params.preset,
    from: params.from,
    to: params.to,
    granularity: params.granularity,
    compare:
      params.compare && params.compare !== "none" ? params.compare : undefined,
    layout:
      params.layout && params.layout !== "auto" ? params.layout : undefined,
    trendline: params.trendline,
    series:
      params.series && params.series.length > 0
        ? JSON.stringify(params.series)
        : undefined,
  };
}

/** A clicked bucket's civil span, narrowing a drill target to that period. */
export interface PlotDrillRange {
  start: string;
  end: string;
}

/**
 * The drill target's filters in list column-filter vocabulary (`{ id, value }`
 * with string values). A clicked bucket replaces the target's date filter with
 * that bucket's `from..to` range bounds.
 */
export function drillListFilters(
  drill: PlotDrillTarget,
  range?: PlotDrillRange | null,
): Array<{ id: string; value: string | string[] }> {
  const dateId = range ? drill.dateFilterId : undefined;
  const filters = drill.filters
    .filter((filter) => filter.id !== dateId)
    .map((filter) => ({
      id: filter.id,
      value:
        typeof filter.value === "boolean"
          ? String(filter.value)
          : typeof filter.value === "string"
            ? filter.value
            : [...filter.value],
    }));
  if (range && dateId) {
    filters.push({ id: dateId, value: `${range.start}..${range.end}` });
  }
  return filters;
}

/**
 * The entity list URL (path + search) that shows exactly the records behind a
 * drill target, encoded the same way the list writes its own filters. Needs
 * the entity's metadata in `queryClient` (`entityMetadataQueryOptions`).
 * Returns null for an entity without a browser list route.
 */
export function buildDrillListLink(
  queryClient: QueryClient,
  drill: PlotDrillTarget,
  range?: PlotDrillRange | null,
): string | null {
  if (!isBrowserRoutedEntity(drill.entity)) return null;
  return entityListHref(queryClient, drill.entity, {
    filters: drillListFilters(drill, range),
  });
}

/** Same records opened in the list's built-in Pivot view, grouped as declared. */
export function buildDrillPivotLink(
  queryClient: QueryClient,
  drill: PlotDrillTarget,
  range?: PlotDrillRange | null,
): string | null {
  if (!drill.supportsPivot || !isBrowserRoutedEntity(drill.entity)) {
    return null;
  }
  return entityListHref(queryClient, drill.entity, {
    filters: drillListFilters(drill, range),
    view: PIVOT_VIEW_ID,
    groupBy: drill.pivotGroupBy ? [{ key: drill.pivotGroupBy }] : undefined,
  });
}
