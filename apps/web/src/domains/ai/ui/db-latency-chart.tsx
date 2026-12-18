import type { dbMetricsBucketSchema } from "@cubby/schemas/ai";
import type { z } from "zod";

import {
  TelemetryKey,
  TelemetryPeriodChart,
  telemetryAxes,
  telemetryDelta,
} from "~/domains/system/ui/telemetry-period-chart";
import {
  bandSeries,
  orchardAxisStyle,
  splitPartialLineSeries,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";

type Bucket = z.infer<typeof dbMetricsBucketSchema>;
const HOUR = 60 * 60 * 1000;
const QUANTILES = [
  { key: "durationMsP50", label: "p50", color: "var(--chart-1)" },
  { key: "durationMsP95", label: "p95", color: "var(--chart-6)" },
  { key: "durationMsP99", label: "p99", color: "var(--chart-7)" },
] as const;
const OUTCOMES = [
  { key: "errorCount", label: "Errors", color: "var(--destructive)" },
  { key: "rateLimitedCount", label: "HTTP 429", color: "var(--warning-ink)" },
] as const;

export function DbLatencyChart({
  buckets,
  windowEnd,
}: {
  buckets: readonly Bucket[];
  windowEnd?: string;
}) {
  const tokens = useChartTokens();
  const byHour = new Map(
    buckets.map((bucket) => [Date.parse(bucket.bucketStart), bucket]),
  );
  const first = Math.min(...byHour.keys());
  const observedEnd = Math.max(...byHour.keys());
  const end = windowEnd ? Date.parse(windowEnd) : observedEnd + HOUR;
  const last = Math.max(observedEnd, Math.floor((end - 1) / HOUR) * HOUR);
  if (!buckets.length) return null;
  const hours = Array.from(
    { length: (last - first) / HOUR + 1 },
    (_, i) => first + i * HOUR,
  );
  const periods = hours.map((hour) =>
    new Date(hour).toISOString().slice(0, 16).replace("T", " "),
  );
  const partialIndex = end < last + HOUR ? hours.length - 1 : undefined;
  const axes = telemetryAxes(tokens, periods, (label) => label.slice(-5));
  const values = (key: (typeof QUANTILES)[number]["key"]) =>
    hours.map((hour) => byHour.get(hour)?.[key] ?? null);
  return (
    <TelemetryPeriodChart
      title="Database operation latency · UTC hours"
      delta={(i) =>
        telemetryDelta(
          byHour.get(hours[i]!)?.errorCount,
          byHour.get(hours[i - 1]!)?.errorCount,
          "errors vs prior hour",
        )
      }
      periods={periods}
      partialIndex={partialIndex}
      summary={`${formatCount(buckets.reduce((sum, row) => sum + row.invocations, 0))} operations · ${formatCount(buckets.reduce((sum, row) => sum + row.errorCount, 0))} errors · ${formatCount(buckets.reduce((sum, row) => sum + row.rateLimitedCount, 0))} HTTP 429`}
      describe={(i) => {
        const row = byHour.get(hours[i]!);
        return row
          ? [
              ...QUANTILES.map(
                ({ key, label }) => `${label} ${formatDuration(row[key])}`,
              ),
              `${formatCount(row.errorCount)} errors`,
              `${formatCount(row.rateLimitedCount)} HTTP 429`,
            ].join(" · ")
          : "No observed operation latency";
      }}
      legend={[...QUANTILES, ...OUTCOMES].map(({ key, label, color }) => (
        <TelemetryKey key={key} color={color}>
          {label}
        </TelemetryKey>
      ))}
      option={{
        ...axes,
        grid: { ...axes.grid, right: 48 },
        yAxis: [
          {
            ...axes.yAxis,
            axisLabel: {
              ...orchardAxisStyle(tokens).axisLabel,
              formatter: formatDuration,
            },
          },
          { ...axes.yAxis, splitLine: { show: false }, minInterval: 1 },
        ],
        series: [
          ...bandSeries({
            name: "p50–p95",
            low: values("durationMsP50"),
            high: values("durationMsP95"),
            color: "var(--chart-6)",
            tokens,
          }),
          ...QUANTILES.flatMap(({ key, label, color }) =>
            splitPartialLineSeries(values(key), partialIndex, {
              id: key,
              name: label,
              type: "line",
              showSymbol: false,
              connectNulls: false,
              lineStyle: { color: tokens.resolveColor(color), width: 1.5 },
            }),
          ),
          ...OUTCOMES.map(({ key, label, color }, index) => ({
            id: key,
            name: label,
            type: "scatter",
            yAxisIndex: 1,
            symbol: index === 0 ? "triangle" : "diamond",
            symbolSize: 8,
            itemStyle: { color: tokens.resolveColor(color) },
            data: hours.map((hour) => byHour.get(hour)?.[key] || null),
          })),
        ],
      }}
    />
  );
}
