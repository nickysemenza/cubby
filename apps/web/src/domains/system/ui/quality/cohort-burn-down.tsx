import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import {
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import {
  PeriodChart,
  periodAxes,
  periodDelta,
} from "~/ui/data-ink/period-chart";

import type { QualityData } from "./shared";

const SERIES = [
  { key: "totalOpen", label: "Open", color: "var(--destructive)" },
  { key: "totalSatisfied", label: "Satisfied", color: "var(--positive)" },
  { key: "totalExcepted", label: "Exempt", color: "var(--muted-foreground)" },
] as const;

export function cohortHistory(cohorts: QualityData["cohortTrend"]) {
  // The current snapshot uses the live checks. Historical snapshots share legacy rules.
  const historical = cohorts
    .toSorted((a, b) => a.cohortDate.localeCompare(b.cohortDate))
    .slice(0, -1);
  const first = historical[0];
  const last = historical.at(-1);
  if (!first || !last || first === last) return undefined;
  const byDay = new Map(historical.map((row) => [row.cohortDate, row]));
  const periods: string[] = [];
  for (
    let day = first.cohortDate;
    day <= last.cohortDate;
    day = shiftPlainDate(day, 1)
  )
    periods.push(day);
  return { first, last, byDay, periods };
}

export function CohortBurnDown({
  history,
}: {
  history: ReturnType<typeof cohortHistory>;
}) {
  const tokens = useChartTokens();
  if (!history) return null;
  const { first, last, byDay, periods } = history;
  const change = last.totalOpen - first.totalOpen;
  const rows: ChartRowsDatum[] = periods.map((day) => {
    const snapshot = byDay.get(day);
    return {
      key: day,
      label: formatCalendarDay(day, "dateShort"),
      value: snapshot ? snapshot.totalOpen : null,
      color: "var(--destructive)",
      detail: snapshot
        ? `${formatCount(snapshot.totalSatisfied)} satisfied · ${formatCount(snapshot.totalExcepted)} exempt`
        : "No comparable snapshot",
    };
  });
  return (
    <PeriodChart
      sharedCursor
      title="Cohort burn-down · legacy rules"
      ariaLabel="Cohort burn-down · legacy rules"
      delta={(index) =>
        periodDelta(
          byDay.get(periods[index]!)?.totalOpen,
          byDay.get(periods[index - 1]!)?.totalOpen,
          "open vs prior day",
        )
      }
      periods={periods}
      formatPeriod={(day) => formatCalendarDay(day, "dateShort")}
      caption="Historical snapshots share legacy check rules; missing days stay blank rather than zero."
      summary={`${formatCount(last.totalOpen)} open · ${change > 0 ? "+" : ""}${formatCount(change)} across snapshots`}
      describe={(_, period) => {
        const snapshot = byDay.get(period);
        return snapshot
          ? SERIES.map(
              ({ key, label }) =>
                `${formatCount(snapshot[key])} ${label.toLowerCase()}`,
            ).join(" · ")
          : "No comparable snapshot";
      }}
      rows={rows}
      rowsLabel="Open checks by snapshot date"
      formatValue={(v) => formatCount(v)}
      total={null}
      legend={
        <ChartInlineLegend
          className="pt-0"
          items={SERIES.map(({ key, label, color }) => ({
            key,
            label,
            color,
            swatch: "line" as const,
          }))}
        />
      }
      option={{
        ...periodAxes(tokens, periods, (day) =>
          formatCalendarDay(day, "dateShort"),
        ),
        series: SERIES.map(({ key, label, color }) => {
          const ink = tokens.resolveColor(color);
          return {
            id: key,
            name: label,
            type: "line",
            symbol: "circle",
            symbolSize: 4,
            connectNulls: false,
            data: periods.map((day) => byDay.get(day)?.[key] ?? null),
            lineStyle: { color: ink, width: 1.5 },
            itemStyle: { color: ink },
            areaStyle:
              key === "totalOpen" ? { color: ink, opacity: 0.14 } : undefined,
          };
        }),
      }}
    />
  );
}
