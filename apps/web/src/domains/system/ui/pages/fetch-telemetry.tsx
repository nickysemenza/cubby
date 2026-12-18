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
  days,
  periods,
}: {
  days: readonly (Day | undefined)[];
  periods: string[];
}) {
  const tokens = useChartTokens();
  const partialIndex = periods.length - 1;
  const partialIndexes = [0, partialIndex];
  const low = days.map((day) =>
    day && day.durationMsP99 > 0 ? day.durationMsP50 : null,
  );
  const high = days.map((day) =>
    day && day.durationMsP99 > 0 ? day.durationMsP95 : null,
  );
  const rateLimitedCount = days.reduce(
    (sum, day) => sum + (day?.rateLimitedCount ?? 0),
    0,
  );
  const total = days.reduce(
    (sum, day) =>
      sum + (day?.byOutcome.reduce((count, row) => count + row.count, 0) ?? 0),
    rateLimitedCount,
  );
  const series = OUTCOMES.map(({ key, label, color }) => ({
    id: key,
    name: label,
    type: "bar",
    stack: "attempts",
    barMaxWidth: 20,
    itemStyle: { color: tokens.resolveColor(color) },
    data: days.map((day, i) => {
      const value = day ? outcomeCount(day, key) : 0;
      return partialIndexes.includes(i)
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
        index > 0
          ? telemetryDelta(
              days[index]?.rateLimitedCount ?? 0,
              days[index - 1]?.rateLimitedCount ?? 0,
              "HTTP 429 vs prior day",
            )
          : undefined
      }
      periods={periods}
      partialIndexes={partialIndexes}
      summary={`${formatCount(total)} retained attempts · ${formatCount(rateLimitedCount)} HTTP 429`}
      describe={(index) => {
        const day = days[index];
        const p50 = low[index];
        const p95 = high[index];
        return day
          ? [
              ...OUTCOMES.filter(
                ({ key }) => key === "ok" || outcomeCount(day, key) > 0,
              ).map(
                ({ key, label }) =>
                  `${formatCount(outcomeCount(day, key))} ${label}`,
              ),
              p50 == null || p95 == null
                ? "No measurable upstream latency"
                : `${formatDuration(p50)}–${formatDuration(p95)} p50–p95`,
            ].join(" · ")
          : "No retained attempts";
      }}
      legend={[
        ...OUTCOMES.filter(({ key }) =>
          days.some((day) => day && outcomeCount(day, key) > 0),
        ).map(({ key, label, color }) => (
          <TelemetryKey key={key} color={color}>
            {label}
          </TelemetryKey>
        )),
        <TelemetryKey key="latency" color="var(--chart-6)">
          Upstream attempt latency p50–p95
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
  // The rolling 30-day retention window can touch 31 UTC dates.
  const periods = Array.from({ length: 31 }, (_, i) =>
    shiftPlainDate(budget.day, i - 30),
  );
  const outcomesByDay = new Map(
    summary.dailyOutcomes?.map((day) => [day.day, day]),
  );
  const budgetByDay = new Map(
    summary.dailyBudget?.map((day) => [day.day, day]),
  );
  budgetByDay.set(budget.day, budget);
  const history = periods.map((day) => budgetByDay.get(day));
  return (
    <SeriesCursorProvider periods={periods}>
      <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {summary.dailyOutcomes ? (
          <FetchOutcomes
            days={periods.map((day) => outcomesByDay.get(day))}
            periods={periods}
          />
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
              values: history.map((day) => day?.calls ?? 0),
            },
            {
              label: "Browser time",
              value: budget.browserMs,
              cap: budget.browserMsLimit,
              format: formatDuration,
              values: history.map((day) => day?.browserMs ?? 0),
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
              {summary.dailyBudget?.length ? (
                <EChartSparkBars
                  values={values}
                  periods={periods}
                  partialIndex={periods.length - 1}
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
