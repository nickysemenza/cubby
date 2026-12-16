import type {
  PlotCompareMode,
  PlotGranularity,
  PlotLayoutMode,
  PlotQueryOutput,
  PlotSeriesRequest,
  PlotUnit,
} from "@cubby/schemas/plot";

import {
  formatCompactCurrency,
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";

const fmtNum = (value: number, decimals = 0) => formatCount(value, decimals);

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
        return `$${value.toFixed(4)}`;
      }
      return compact ? formatCompactCurrency(value) : formatCurrency(value);
    }
    case "count":
      return formatCount(Math.round(value));
    case "steps":
      return compact
        ? `${fmtNum(value, 0)} steps`
        : `${formatCount(Math.round(value))} steps`;
    case "hours":
      return `${fmtNum(value, compact ? 1 : 2)}h`;
    case "minutes":
      return `${formatCount(Math.round(value))}m`;
    case "kcal":
      return `${formatCount(Math.round(value))} kcal`;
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
    case "hours":
      return `${fmtNum(value, 1)}h`;
    case "minutes":
      return `${fmtNum(value, 0)}m`;
    case "kcal":
      return fmtNum(value, 0);
    case "kilograms":
      return fmtNum(value, 1);
    case "grams":
      return `${fmtNum(value, 0)}g`;
    case "bpm":
      return fmtNum(value, 0);
    case "ms":
      return fmtNum(value, 0);
    case "steps":
      return Math.abs(value) >= 1000
        ? `${fmtNum(value / 1000, 1)}k`
        : fmtNum(value, 0);
    case "percent":
      return `${fmtNum(value, 0)}%`;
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

/** Export any `PlotQueryOutput` to a RFC-4180 CSV download in the browser. */
export function downloadPlotCsv(
  data: PlotQueryOutput,
  filename = "cubby-plot.csv",
) {
  const header = [
    "bucket",
    "start",
    "end",
    ...data.series.map((s) => `${s.label} (${s.unit})`),
  ];
  const rows = data.buckets.map((bucket, idx) => [
    bucket.key,
    bucket.start,
    bucket.end,
    ...data.series.map((s) => {
      const val = s.values[idx];
      if (val === null || val === undefined) return "";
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

/** Encode compact URL search parameters for `/explore` deep-links. */
export function buildExploreSearch(params: {
  preset?: string;
  from?: string;
  to?: string;
  granularity?: PlotGranularity;
  compare?: PlotCompareMode;
  layout?: PlotLayoutMode;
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
    series:
      params.series && params.series.length > 0
        ? JSON.stringify(params.series)
        : undefined,
  };
}
