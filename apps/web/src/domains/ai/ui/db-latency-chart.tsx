import type { dbMetricsBucketSchema } from "@cubby/schemas/ai";
import type { z } from "zod";

import {
  bandSeries,
  orchardAxisStyle,
  PARTIAL_LINE_DASH,
  splitPartialLineSeries,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import {
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { PeriodChart, periodDelta } from "~/ui/data-ink/period-chart";
import { Visualization } from "~/ui/data-ink/visualization";

type Bucket = z.infer<typeof dbMetricsBucketSchema>;
const HOUR = 60 * 60 * 1000;
const QUANTILES = [
  {
    key: "durationMsP50",
    activeWall: "queryActiveWallMsP50",
    label: "p50",
    color: "var(--chart-1)",
  },
  {
    key: "durationMsP95",
    activeWall: "queryActiveWallMsP95",
    label: "p95",
    color: "var(--chart-6)",
  },
  {
    key: "durationMsP99",
    activeWall: "queryActiveWallMsP99",
    label: "p99",
    color: "var(--chart-7)",
  },
] as const;
const OUTCOMES = [
  { key: "errorCount", label: "Errors", color: "var(--destructive)" },
  { key: "rateLimitedCount", label: "HTTP 429", color: "var(--warning-ink)" },
] as const;

export function DbLatencyChart({
  buckets,
  windowStart,
  windowEnd,
}: {
  buckets?: readonly Bucket[] | null;
  windowStart?: string;
  windowEnd?: string;
}) {
  const tokens = useChartTokens();
  if (!buckets)
    return (
      <Visualization
        state={{ status: "empty" }}
        title="Database operation latency · PT hours"
        message="Hourly database telemetry is unavailable."
      />
    );
  const byHour = new Map(
    buckets.map((bucket) => [Date.parse(bucket.bucketStart), bucket]),
  );
  const start = windowStart
    ? Date.parse(windowStart)
    : Math.min(...byHour.keys());
  const end = windowEnd
    ? Date.parse(windowEnd)
    : Math.max(...byHour.keys()) + HOUR;
  if (!(start < end))
    return (
      <Visualization
        state={{ status: "empty" }}
        title="Database operation latency · PT hours"
        message="No database operations recorded in this window."
      />
    );
  const first = Math.floor(start / HOUR) * HOUR;
  const last = Math.floor((end - 1) / HOUR) * HOUR;
  const hours = Array.from(
    { length: (last - first) / HOUR + 1 },
    (_, i) => first + i * HOUR,
  );
  const periods = hours.map((hour) => formatInstant(hour, "monthDayTime"));
  const axisLabels = new Map(
    hours.map((hour, index) => [periods[index]!, formatInstant(hour, "clock")]),
  );
  const partialStart = start > first;
  const partialEnd = end < last + HOUR ? hours.length - 1 : undefined;
  const partialIndexes = [
    ...(partialStart ? [0] : []),
    ...(partialEnd !== undefined && (!partialStart || partialEnd !== 0)
      ? [partialEnd]
      : []),
  ];
  const rows = hours.map((hour) => byHour.get(hour));
  const values = (key: (typeof QUANTILES)[number]["key"]) =>
    rows.map((row) => row?.[key] ?? null);
  const total = (key: "invocations" | "errorCount" | "rateLimitedCount") =>
    formatCount(rows.reduce((sum, row) => sum + (row?.[key] ?? 0), 0));
  const latencySeries: Record<string, unknown>[] = [
    ...bandSeries({
      name: "p50–p95",
      low: values("durationMsP50"),
      high: values("durationMsP95"),
      color: "var(--chart-6)",
      tokens,
    }),
    ...QUANTILES.flatMap(({ key, label, color }) => {
      const points = values(key);
      const line = {
        id: key,
        name: label,
        type: "line",
        symbolSize: 4,
        connectNulls: false,
        lineStyle: { color: tokens.resolveColor(color), width: 1.5 },
        itemStyle: { color: tokens.resolveColor(color) },
      };
      if (!partialStart)
        return splitPartialLineSeries(points, partialEnd, line);
      return [
        ...splitPartialLineSeries(
          points.map((value, i) => (i === 0 ? null : value)),
          partialEnd,
          line,
        ),
        {
          ...line,
          id: `${key}:start`,
          data: points.map((value, i) => (i <= 1 ? value : null)),
          lineStyle: { ...line.lineStyle, type: PARTIAL_LINE_DASH },
        },
      ];
    }),
  ];
  const outcomeSeries: Record<string, unknown>[] = OUTCOMES.map(
    ({ key, label, color }, index) => ({
      id: key,
      name: label,
      type: "scatter",
      symbol: index === 0 ? "triangle" : "diamond",
      symbolSize: 8,
      itemStyle: { color: tokens.resolveColor(color) },
      data: rows.map((row) => row?.[key] || null),
    }),
  );
  const chartRows: ChartRowsDatum[] = periods.map((period, i) => {
    const row = rows[i];
    const detail = row
      ? [
          `p50 ${formatDuration(row.durationMsP50)}`,
          `p95 ${formatDuration(row.durationMsP95)}`,
          row.errorCount ? `${formatCount(row.errorCount)} errors` : null,
          row.rateLimitedCount
            ? `${formatCount(row.rateLimitedCount)} HTTP 429`
            : null,
          partialIndexes.includes(i) ? "partial" : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : partialIndexes.includes(i)
        ? "partial"
        : undefined;
    return {
      key: period,
      label: period,
      value: row ? row.durationMsP95 : null,
      formatValue: (v) => (v == null ? "—" : formatDuration(v)),
      color: "var(--chart-6)",
      detail,
    };
  });
  return (
    <PeriodChart
      title="Database operation latency · PT hours"
      ariaLabel="Database operation latency · PT hours"
      chartClassName="h-72"
      delta={(i) =>
        i > 0 && !partialIndexes.includes(i) && !partialIndexes.includes(i - 1)
          ? periodDelta(
              rows[i]?.errorCount ?? 0,
              rows[i - 1]?.errorCount ?? 0,
              "errors vs prior hour",
            )
          : undefined
      }
      periods={periods}
      partialIndexes={partialIndexes}
      formatAxisLabel={(label) => axisLabels.get(label) ?? label}
      caption="Hourly outcomes show errors and HTTP 429. Route totals include HTTP 503 refusals. A 503 counts as an error only when the operation logged an error."
      summary={`${total("invocations")} operations · ${total("errorCount")} errors · ${total("rateLimitedCount")} HTTP 429`}
      describe={(i) => {
        const row = rows[i];
        return row
          ? [
              `Operation ${QUANTILES.map(({ key, label }) => `${label} ${formatDuration(row[key])}`).join(", ")}`,
              `SQL active wall ${QUANTILES.map(({ activeWall, label }) => `${label} ${formatDuration(row[activeWall])}`).join(", ")}`,
              `${formatCount(row.errorCount)} errors`,
              `${formatCount(row.rateLimitedCount)} HTTP 429`,
            ].join(" · ")
          : "No database operations recorded";
      }}
      rows={chartRows}
      rowsLabel="Hourly database p95 latency and outcomes"
      formatValue={(v) => formatDuration(v)}
      total={null}
      legend={
        <ChartInlineLegend
          className="pt-0"
          items={[...QUANTILES, ...OUTCOMES].map(({ key, label, color }) => ({
            key,
            label,
            color,
          }))}
        />
      }
      panels={[
        {
          id: "latency",
          label: "Operation latency",
          height: 1.5,
          yAxis: {
            min: 0,
            splitNumber: 3,
            axisLabel: {
              ...orchardAxisStyle(tokens).axisLabel,
              formatter: formatDuration,
            },
          },
          series: latencySeries,
        },
        {
          id: "outcomes",
          label: "Errors & HTTP 429",
          height: 1,
          yAxis: {
            min: 0,
            minInterval: 1,
            splitNumber: 2,
          },
          series: outcomeSeries,
        },
      ]}
    />
  );
}
