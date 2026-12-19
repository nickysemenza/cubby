import type { SourcesOverview } from "@cubby/schemas/observability";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";

import {
  TelemetryKey,
  TelemetryPeriodChart,
  telemetryAxes,
  telemetryDelta,
} from "../telemetry-period-chart";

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
}: {
  history: NonNullable<Data["receiptHistory"]>;
}) {
  const tokens = useChartTokens();
  const periods = sourceTelemetryPeriods(history);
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
  return (
    <TelemetryPeriodChart
      title="Sync receipts & provider gates · 7d UTC"
      sharedCursor
      delta={(index) =>
        telemetryDelta(
          sumMetric(receiptsByDay[index] ?? [], "receipts"),
          sumMetric(receiptsByDay[index - 1] ?? [], "receipts"),
          "receipts vs prior day",
        )
      }
      periods={periods}
      partialIndexes={[last]}
      formatPeriod={(day) => `${formatCalendarDay(day, "dateShort")} UTC`}
      summary={display(receiptRows)}
      describe={(index) => display(receiptsByDay[index] ?? [])}
      legend={[
        ...[...CONNECTORS, ...GATES].map(({ id, label, color }) => (
          <TelemetryKey key={id} color={color}>
            {label}
          </TelemetryKey>
        )),
        <span key="coverage">
          Gate counts reflect connectors that record them.
        </span>,
      ]}
      option={{
        ...telemetryAxes(tokens, periods, (day) =>
          formatCalendarDay(day, "dateShort"),
        ),
        series: [
          ...CONNECTORS.map(({ id, label, color }) =>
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
          ...GATES.map(({ id, label, color }) =>
            bar(
              id,
              label,
              color,
              "gates",
              receiptsByDay.map((rows) => sumMetric(rows, id)),
            ),
          ),
        ],
      }}
    />
  );
}
