import type {
  PlotCompareMode,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";

import {
  formatPlotDelta,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { seriesDisplayLabel } from "~/domains/plot/ui/plot-legend";
import { formatCount, formatPercent } from "~/lib/number-format";

interface DailyExtreme {
  date: string;
  label: string;
  cents: number;
  isPartial: boolean;
}

export interface DailyExtremesSummary {
  observedDays: number;
  totalDays: number;
  meanDailyCents: number | null;
  peakDays: DailyExtreme[];
  creditDays: DailyExtreme[];
  hasPartialLast: boolean;
}

/**
 * Extracts observed daily pace and extreme positive/credit days from a daily
 * `expense.spending_net` plot response without synthesizing missing days.
 */
export function summarizeDailyExtremes(
  data: PlotQueryOutput,
): DailyExtremesSummary {
  const series = data.series[0];
  if (!series) {
    return {
      observedDays: 0,
      totalDays: data.buckets.length,
      meanDailyCents: null,
      peakDays: [],
      creditDays: [],
      hasPartialLast: Boolean(data.buckets.at(-1)?.isPartial),
    };
  }

  const observed: DailyExtreme[] = [];
  let sumCents = 0;

  for (let i = 0; i < data.buckets.length; i++) {
    const bucket = data.buckets[i];
    const cents = series.values[i];
    if (!bucket || cents == null || !Number.isFinite(cents)) continue;
    sumCents += cents;
    observed.push({
      date: bucket.start,
      label: bucket.label,
      cents,
      isPartial: bucket.isPartial,
    });
  }

  const positiveDays = observed
    .filter((day) => day.cents > 0)
    .sort((a, b) => b.cents - a.cents);
  const negativeDays = observed
    .filter((day) => day.cents < 0)
    .sort((a, b) => a.cents - b.cents);

  return {
    observedDays: observed.length,
    totalDays: data.buckets.length,
    meanDailyCents:
      observed.length > 0 ? Math.round(sumCents / observed.length) : null,
    peakDays: positiveDays.slice(0, 3),
    creditDays: negativeDays.slice(0, 2),
    hasPartialLast: Boolean(data.buckets.at(-1)?.isPartial),
  };
}

/**
 * Builds the one-line Spending report takeaway directly from the authoritative
 * rollup and top category series.
 */
export function summarizeSpendingTakeaway({
  totalSeries,
  categorySeries,
  positiveDenominator,
  compare,
  parentLabel,
  attributionLabel,
}: {
  totalSeries: PlotSeriesOut | null;
  categorySeries: readonly PlotSeriesOut[];
  positiveDenominator: number;
  compare: PlotCompareMode;
  parentLabel?: string;
  attributionLabel?: string;
}): string {
  const netCents = totalSeries?.total ?? null;
  const count = totalSeries?.count ?? 0;
  const scopeParts = [parentLabel, attributionLabel].filter(Boolean);
  const scopePrefix =
    scopeParts.length > 0 ? `${scopeParts.join(" · ")}: ` : "";

  if (netCents === null) {
    return scopeParts.length > 0
      ? `No settled spending recorded for ${scopeParts.join(" · ")} in this window`
      : "No settled spending recorded for this window";
  }

  const parts: string[] = [
    `${scopePrefix}${formatPlotValue(netCents, "currency_cents")} net across ${formatCount(count)} ${count === 1 ? "expense" : "expenses"}`,
  ];

  const delta =
    compare !== "none"
      ? formatPlotDelta(
          netCents,
          totalSeries?.compareTotal ?? null,
          "currency_cents",
        )
      : null;
  if (delta) {
    const compareNoun =
      compare === "prior_year" ? "prior year" : "prior period";
    parts.push(
      `${delta.text}${delta.pctText ? ` (${delta.pctText})` : ""} vs ${compareNoun}`,
    );
  }

  const topDriver = categorySeries.find(
    (s) => s.role === "named" && (s.total ?? 0) > 0,
  );
  if (topDriver && topDriver.total != null) {
    const share =
      positiveDenominator > 0
        ? ` (${formatPercent(topDriver.total / positiveDenominator, { maximumFractionDigits: 0 })})`
        : "";
    parts.push(`led by ${seriesDisplayLabel(topDriver)}${share}`);
  }

  return parts.join(" · ");
}
