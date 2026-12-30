import type { SourcesOverview } from "@cubby/schemas/observability";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { PeriodChart, periodDelta } from "~/ui/data-ink/period-chart";

type Data = NonNullable<SourcesOverview["data"]>;
const CONNECTORS = [
  { id: "shop", label: "Shop", color: "var(--chart-1)" },
  { id: "parcel", label: "Parcel", color: "var(--chart-4)" },
  { id: "google-calendar", label: "Google Calendar", color: "var(--chart-6)" },
  { id: "messages", label: "Messages", color: "var(--chart-7)" },
] as const;
const GATES = [
  {
    id: "upstream429Count",
    label: "Upstream 429",
    color: "var(--warning-ink)",
  },
  {
    id: "localDeferralCount",
    label: "Local deferrals",
    color: "var(--destructive)",
  },
] as const;

export function sourceTelemetryPeriods(history: Data["receiptHistory"]) {
  return history
    ? [
        ...new Set(
          CONNECTORS.flatMap(({ id }) => history[id].map(({ day }) => day)),
        ),
      ].sort()
    : [];
}

export function SourceTelemetry({
  history,
  periods: providedPeriods,
}: {
  history: NonNullable<Data["receiptHistory"]>;
  periods?: readonly string[];
}) {
  const tokens = useChartTokens();
  const periods = providedPeriods ?? sourceTelemetryPeriods(history);
  const last = periods.length - 1;
  const receiptRows = CONNECTORS.flatMap(({ id }) => history[id]);
  const receiptsByDay = periods.map((period) =>
    receiptRows.filter(({ day }) => day === period),
  );
  const sumMetric = (
    rows: typeof receiptRows,
    key: "receipts" | (typeof GATES)[number]["id"],
  ) => {
    const counts = rows.flatMap((row) => (row[key] === null ? [] : [row[key]]));
    return counts.length ? counts.reduce((sum, count) => sum + count, 0) : null;
  };
  const display = (rows: typeof receiptRows) =>
    [{ id: "receipts", label: "receipts" } as const, ...GATES]
      .map(({ id, label }) => {
        const value = sumMetric(rows, id);
        return value === null
          ? `${label} unavailable`
          : `${formatCount(value)} ${label}`;
      })
      .join(" · ");
  const bar = (
    id: string,
    name: string,
    color: string,
    stack: string,
    values: (number | null)[],
  ) => ({
    id,
    name,
    type: "bar",
    stack,
    barMaxWidth: 25,
    itemStyle: { color: tokens.resolveColor(color) },
    data: values.map((value, index) =>
      index === last && value !== null
        ? { value, itemStyle: { opacity: 0.48, borderType: "dashed" } }
        : value,
    ),
  });
  if (!periods.length) return null;
  const tableRows: ChartRowsDatum[] = periods.map((period, index) => {
    const dayRows = receiptsByDay[index] ?? [];
    const connectors = CONNECTORS.map(({ id, label }) => {
      const value =
        history[id].find(({ day }) => day === period)?.receipts ?? null;
      return value === null
        ? `${label} unavailable`
        : `${label} ${formatCount(value)}`;
    });
    const gates = GATES.map(({ id, label }) => {
      const val = sumMetric(dayRows, id);
      return val === null
        ? `${label.toLowerCase()} unavailable`
        : `${formatCount(val)} ${label.toLowerCase()}`;
    });
    return {
      key: period,
      label: `${formatCalendarDay(period, "dateShort")} UTC`,
      value: sumMetric(dayRows, "receipts"),
      color: "var(--chart-1)",
      detail: [
        connectors.join(", "),
        gates.join(" · "),
        index === last ? "partial" : null,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  });
  return (
    <PeriodChart
      title="Sync receipts & provider gates · 7d UTC"
      ariaLabel="Sync receipts & provider gates · 7d UTC"
      sharedCursor
      chartClassName="h-72"
      delta={(index) =>
        periodDelta(
          sumMetric(receiptsByDay[index] ?? [], "receipts"),
          sumMetric(receiptsByDay[index - 1] ?? [], "receipts"),
          "receipts vs prior day",
        )
      }
      periods={periods}
      partialIndexes={[last]}
      formatPeriod={(day) => `${formatCalendarDay(day, "dateShort")} UTC`}
      formatAxisLabel={(day) => formatCalendarDay(day, "dateShort")}
      summary={display(receiptRows)}
      describe={(index) => display(receiptsByDay[index] ?? [])}
      rows={tableRows}
      rowsLabel="Daily sync receipts and provider gate counts"
      formatValue={(value) => formatCount(value)}
      total={sumMetric(receiptRows, "receipts")}
      totalLabel="Total receipts"
      caption="Gate counts reflect connectors that record them."
      legend={
        <ChartInlineLegend
          className="pt-0"
          items={[...CONNECTORS, ...GATES].map(({ id, label, color }) => ({
            key: id,
            label,
            color,
          }))}
        />
      }
      panels={[
        {
          id: "receipts",
          label: "Sync receipts by connector",
          height: 1.3,
          yAxis: { min: 0, splitNumber: 3 },
          series: CONNECTORS.map(({ id, label, color }) =>
            bar(
              id,
              label,
              color,
              "receipts",
              periods.map(
                (period) =>
                  history[id].find(({ day }) => day === period)?.receipts ??
                  null,
              ),
            ),
          ),
        },
        {
          id: "gates",
          label: "Provider gate counts",
          height: 1,
          yAxis: { min: 0, minInterval: 1, splitNumber: 2 },
          series: GATES.map(({ id, label, color }) =>
            bar(
              id,
              label,
              color,
              "gates",
              receiptsByDay.map((rows) => sumMetric(rows, id)),
            ),
          ),
        },
      ]}
    />
  );
}
