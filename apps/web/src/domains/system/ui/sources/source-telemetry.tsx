import type { SourcesOverview } from "@cubby/schemas/observability";

import { HouseholdTag } from "~/domains/ledger-party/ui/member-scope";
import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import { Section } from "~/ui/surfaces/section";

type Data = NonNullable<SourcesOverview["data"]>;
type History = NonNullable<Data["receiptHistory"]>;

const CONNECTORS = [
  { id: "shop", label: "Shop" },
  { id: "parcel", label: "Parcel" },
  { id: "google-calendar", label: "Google Calendar" },
  { id: "messages", label: "Messages" },
] as const satisfies readonly { id: keyof History; label: string }[];
const LIMITS = [
  {
    id: "upstream429Count",
    label: "refused by the provider",
    color: "var(--warning-ink)",
  },
  {
    id: "localDeferralCount",
    label: "held back by Cubby",
    color: "var(--destructive)",
  },
] as const;

const sum = (values: readonly (number | null)[]) => {
  const known = values.filter((value) => value !== null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
};

/**
 * Requests providers refused or Cubby held back, by day. What each source
 * brought in sits on its own row, so only the limits are charted here.
 */
export function SourceTelemetry({ history }: { history: History }) {
  const tokens = useChartTokens();
  const periods = [
    ...new Set(
      CONNECTORS.flatMap(({ id }) => history[id].map(({ day }) => day)),
    ),
  ].sort();
  if (!periods.length) return null;
  const last = periods.length - 1;
  const rowsOn = (day?: string) =>
    CONNECTORS.flatMap(({ id }) =>
      history[id].filter((row) => day === undefined || row.day === day),
    );
  const describe = (day?: string) =>
    LIMITS.map(({ id, label }) => {
      const value = sum(rowsOn(day).map((row) => row[id]));
      return `${value === null ? "unknown" : formatCount(value)} ${label}`;
    }).join(" · ");
  const totalOn = (day?: string) =>
    sum(LIMITS.flatMap(({ id }) => rowsOn(day).map((row) => row[id])));
  const total = totalOn();
  const window = `in ${formatCount(periods.length)} days`;
  const tableRows: ChartRowsDatum[] = periods.map((day, index) => ({
    key: day,
    label: `${formatCalendarDay(day, "dateShort")} UTC`,
    value: totalOn(day),
    color: "var(--warning-ink)",
    detail: [
      ...CONNECTORS.flatMap(({ id, label }) => {
        const row = history[id].find((candidate) => candidate.day === day);
        const count = row
          ? sum([row.upstream429Count, row.localDeferralCount])
          : null;
        return count ? [`${label} ${formatCount(count)}`] : [];
      }),
      ...(index === last ? ["partial"] : []),
    ].join(" · "),
  }));

  return (
    <Section
      headingAs="h2"
      title="Provider limits by day"
      actions={<HouseholdTag />}
      caption={
        total === 0
          ? `No request limited ${window}.`
          : `${describe()} ${window}`
      }
      disclosure={total === 0 ? undefined : { defaultOpen: false }}
    >
      {total === 0 ? null : (
        <PeriodChart
          title="Limited requests"
          ariaLabel="Limited requests by day, UTC"
          sharedCursor
          chartClassName="h-44"
          periods={periods}
          partialIndexes={[last]}
          formatPeriod={(day) => `${formatCalendarDay(day, "dateShort")} UTC`}
          formatAxisLabel={(day) => formatCalendarDay(day, "dateShort")}
          summary={describe()}
          describe={(index) => describe(periods[index])}
          rows={tableRows}
          rowsLabel="Limited requests by day"
          formatValue={(value) => formatCount(value)}
          total={total}
          totalLabel="Limited requests"
          legend={
            <ChartInlineLegend
              className="pt-0"
              items={LIMITS.map(({ id, label, color }) => ({
                key: id,
                label,
                color,
              }))}
            />
          }
          panels={[
            {
              id: "limits",
              label: "Limited requests",
              yAxis: { min: 0, minInterval: 1, splitNumber: 2 },
              series: LIMITS.map(({ id, label, color }) => ({
                id,
                name: label,
                type: "bar",
                stack: "limits",
                barMaxWidth: 25,
                itemStyle: { color: tokens.resolveColor(color) },
                data: periods.map((day, index) => {
                  const value = sum(rowsOn(day).map((row) => row[id]));
                  return index === last && value !== null
                    ? {
                        value,
                        itemStyle: { opacity: 0.48, borderType: "dashed" },
                      }
                    : value;
                }),
              })),
            },
          ]}
        />
      )}
    </Section>
  );
}
