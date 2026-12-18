import type { WebFetchSummary } from "@cubby/schemas/web-fetch";

import {
  bandSeries,
  orchardAxisStyle,
  splitPartialLineSeries,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { EChartBulletBar, EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { Eyebrow } from "~/ui/primitives/eyebrow";

import {
  TelemetryKey,
  TelemetryPeriodChart,
  telemetryAxes,
  telemetryDelta,
} from "../telemetry-period-chart";

const OUTCOMES = [
  { key: "ok", label: "OK", color: "var(--chart-1)" },
  { key: "429", label: "429", color: "var(--warning-ink)" },
  { key: "bot_blocked", label: "Bot blocked", color: "var(--destructive)" },
  { key: "timeout", label: "Timeout", color: "var(--chart-3)" },
  { key: "error", label: "Error", color: "var(--chart-5)" },
  { key: "other", label: "Other outcomes", color: "var(--chart-neutral)" },
] as const;

type Day = NonNullable<WebFetchSummary["dailyOutcomes"]>[number];

function outcomeCount(day: Day, key: string) {
  if (key === "429") return day.rateLimitedCount;
  if (key === "other")
    return day.byOutcome.reduce(
      (sum, row) =>
        OUTCOMES.some((outcome) => outcome.key === row.key)
          ? sum
          : sum + row.count,
      0,
    );
  return day.byOutcome.find((row) => row.key === key)?.count ?? 0;
}

function FetchOutcomes({
  summary,
  periods,
}: {
  summary: WebFetchSummary;
  periods: string[];
}) {
  const tokens = useChartTokens();
  const days = summary.dailyOutcomes ?? [];
  const byDay = new Map(days.map((day) => [day.day, day]));
  const partialIndex = periods.length - 1;
  const low = periods.map((day) => byDay.get(day)?.durationMsP50 ?? null);
  const high = periods.map((day) => byDay.get(day)?.durationMsP95 ?? null);
  const series = OUTCOMES.map(({ key, label, color }) => ({
    id: key,
    name: label,
    type: "bar",
    stack: "attempts",
    barMaxWidth: 20,
    itemStyle: { color: tokens.resolveColor(color) },
    data: periods.map((period, i) => {
      const day = byDay.get(period);
      const value = day ? outcomeCount(day, key) : 0;
      return i === partialIndex
        ? { value, itemStyle: { opacity: 0.48, borderType: "dashed" } }
        : value;
    }),
  }));
  const median = {
    id: "p50",
    name: "p50",
    type: "line",
    yAxisIndex: 1,
    showSymbol: false,
    connectNulls: false,
    lineStyle: { color: tokens.palette[5], width: 1 },
  };
  const axes = telemetryAxes(tokens, periods, (day) =>
    formatCalendarDay(day, "dateShort"),
  );
  return (
    <TelemetryPeriodChart
      title="Fetch volume & outcomes · 30d UTC"
      sharedCursor
      delta={(index) =>
        telemetryDelta(
          byDay.get(periods[index]!)?.rateLimitedCount,
          byDay.get(periods[index - 1]!)?.rateLimitedCount,
          "HTTP 429 vs prior day",
        )
      }
      periods={periods}
      partialIndex={partialIndex}
      summary={`${formatCount(summary.total)} retained attempts · ${formatCount(days.reduce((sum, day) => sum + day.rateLimitedCount, 0))} HTTP 429`}
      describe={(_, period) => {
        const day = byDay.get(period);
        return day
          ? [
              ...OUTCOMES.filter(
                ({ key }) => key === "ok" || outcomeCount(day, key) > 0,
              ).map(
                ({ key, label }) =>
                  `${formatCount(outcomeCount(day, key))} ${label}`,
              ),
              `${formatDuration(day.durationMsP50)}–${formatDuration(day.durationMsP95)} p50–p95`,
            ].join(" · ")
          : "No retained attempts";
      }}
      legend={[
        ...OUTCOMES.filter(({ key }) =>
          days.some((day) => outcomeCount(day, key) > 0),
        ).map(({ key, label, color }) => (
          <TelemetryKey key={key} color={color}>
            {label}
          </TelemetryKey>
        )),
        <TelemetryKey key="latency" color="var(--chart-6)">
          Latency p50–p95
        </TelemetryKey>,
      ]}
      option={{
        ...axes,
        grid: { ...axes.grid, right: 58 },
        yAxis: [
          axes.yAxis,
          {
            ...axes.yAxis,
            splitLine: { show: false },
            axisLabel: {
              ...orchardAxisStyle(tokens).axisLabel,
              formatter: formatDuration,
            },
          },
        ],
        series: [
          ...series,
          ...bandSeries({
            name: "p50–p95",
            low,
            high,
            color: "var(--chart-6)",
            tokens,
          }).map((item) => ({ ...item, yAxisIndex: 1 })),
          ...splitPartialLineSeries(low, partialIndex, median),
        ],
      }}
    />
  );
}

export function FetchTelemetry({ summary }: { summary: WebFetchSummary }) {
  const { budget } = summary;
  const history = summary.dailyBudget ?? [];
  const periods = Array.from({ length: 30 }, (_, i) =>
    shiftPlainDate(summary.budget.day, i - 29),
  );
  const budgetPeriods = history.map(({ day }) => day);
  return (
    <SeriesCursorProvider periods={periods}>
      <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {summary.dailyOutcomes ? (
          <FetchOutcomes summary={summary} periods={periods} />
        ) : null}
        <section
          aria-label="Browser budget burn"
          className="grid min-w-0 grid-cols-1 content-start gap-3 rounded-sheet border border-border bg-card p-3"
        >
          <Eyebrow as="h3">Browser budget burn</Eyebrow>
          <p className="font-mono text-xs text-muted-foreground">
            {budget.day} UTC · partial
          </p>
          {[
            {
              label: "Browser calls",
              value: budget.calls,
              cap: budget.callLimit,
              format: formatCount,
              values: history.map((day) => day.calls),
            },
            {
              label: "Browser time",
              value: budget.browserMs,
              cap: budget.browserMsLimit,
              format: formatDuration,
              values: history.map((day) => day.browserMs),
            },
          ].map(({ label, value, cap, format, values }) => (
            <div key={label} className="grid min-w-0 grid-cols-1 gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs">
                <span>{label}</span>
                <span className="font-mono tabular-nums">
                  {format(value)} / {format(cap)}
                </span>
              </div>
              <EChartBulletBar
                actual={value}
                target={cap}
                label={`${label}, ${format(value)} of ${format(cap)}`}
              />
              {values.length ? (
                <EChartSparkBars
                  values={values}
                  periods={budgetPeriods}
                  partialIndex={budgetPeriods.indexOf(budget.day)}
                  label={`${label} by UTC day`}
                  formatValue={format}
                  width="100%"
                />
              ) : null}
            </div>
          ))}
        </section>
      </div>
    </SeriesCursorProvider>
  );
}
