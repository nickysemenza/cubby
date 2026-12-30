import type {
  PlotGranularity,
  PlotSparklinesInput,
  PlotSparklinesOutput,
  PlotUnit,
} from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { formatPlotValue } from "~/domains/plot/ui/plot-format";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { shiftPlainDateMonths } from "~/lib/household-date";
import { EChartRangePill, EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { NoneValue } from "~/ui/primitives/none-value";

/** At most 100 ids per batched read (the contract's bound). */
const MAX_IDS = 100;

/**
 * One batched `plot.sparklines` read for every visible row: a 50-row table
 * costs the same single request as a 5-row one. Ids are sorted so the cache
 * key does not change with row order.
 */
export function useSparklines({
  metric,
  dimension,
  categoryMode,
  ids,
  dateFrom,
  dateTo,
  granularity,
  filters,
  enabled = true,
}: {
  metric: PlotSparklinesInput["metric"];
  dimension: PlotSparklinesInput["dimension"];
  categoryMode?: PlotSparklinesInput["categoryMode"];
  ids: readonly (string | null | undefined)[];
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
  filters?: PlotSparklinesInput["filters"];
  enabled?: boolean;
}) {
  const sorted = useMemo(
    () =>
      [...new Set(ids.filter((id): id is string => Boolean(id)))]
        .sort()
        .slice(0, MAX_IDS),
    [ids],
  );
  return useQuery({
    ...plot.sparklines.queryOptions({
      metric,
      dimension,
      categoryMode,
      ids: sorted.length > 0 ? sorted : ["-"],
      dateFrom,
      dateTo,
      granularity,
      filters,
    }),
    enabled: enabled && sorted.length > 0,
    placeholderData: (prev) => prev,
  });
}

/** The trailing twelve calendar months through `today` (monthly buckets). */
export function trailingYear(today: string) {
  return {
    dateFrom: shiftPlainDateMonths(`${today.slice(0, 7)}-01`, -11),
    dateTo: today,
    granularity: "month" as const,
  };
}

type SparkEntry = PlotSparklinesOutput["seriesById"][string];

/** Bars of one row's buckets, joined to the page cursor by bucket key. */
export function SparkTrend({
  entry,
  data,
  label,
}: {
  entry: SparkEntry | undefined;
  data: PlotSparklinesOutput | undefined;
  label: string;
}) {
  if (!entry || !data || !entry.values.some((v) => v != null))
    return <NoneValue className="text-xs" />;
  const format = (v: number) => formatPlotValue(v, data.unit);
  return (
    <EChartSparkBars
      values={entry.values}
      periods={data.buckets.map((b) => b.key)}
      partialLast={data.buckets.at(-1)?.isPartial}
      polarity="expense"
      p50={entry.p50}
      width={96}
      height={22}
      label={label}
      describe={(i) =>
        (data.buckets[i]?.label ?? "") +
        ", " +
        (entry.values[i] == null ? "no spend" : format(entry.values[i])) +
        (data.buckets[i]?.isPartial ? " · partial" : "")
      }
      formatValue={format}
    />
  );
}

/** Min–max of one row's buckets, its median tick and the latest bucket's dot. */
export function SparkRange({
  entry,
  unit,
  label,
}: {
  entry: SparkEntry | undefined;
  unit: PlotUnit | undefined;
  label: string;
}) {
  if (
    !entry ||
    !unit ||
    entry.min == null ||
    entry.max == null ||
    entry.min === entry.max
  )
    return <NoneValue className="text-xs" />;
  const format = (v: number) => formatPlotValue(v, unit, true);
  return (
    <EChartRangePill
      min={entry.min}
      max={entry.max}
      p50={entry.p50}
      value={entry.latest}
      width={96}
      height={18}
      label={`${label}: latest ${entry.latest == null ? "unavailable" : format(entry.latest)}, range ${format(entry.min)}–${format(entry.max)}${entry.p50 != null ? `, median ${format(entry.p50)}` : ""}`}
    />
  );
}
