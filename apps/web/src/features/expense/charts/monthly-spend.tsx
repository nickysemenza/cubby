import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import { CalendarDotsIcon } from "@phosphor-icons/react/dist/csr/CalendarDots";
import { useMemo } from "react";

import { monthLabel } from "~/features/project/project-formatting";
import {
  nivoBarChrome,
  nivoChartTheme,
  nivoCurrencyAxis,
  sunroomHatchDefs,
} from "~/lib/nivo-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartTooltip } from "~/ui/data-ink/chart-tooltip";
import { ChartSwatch, NivoChartCard } from "~/ui/data-ink/nivo-chart-card";
import { ResponsiveBar } from "~/ui/data-ink/nivo-responsive";
import { Visualization } from "~/ui/data-ink/visualization";

type MonthDatum = {
  month: string;
  label: string;
  /** Spent and credited: `actual - credits`. */
  settled: number;
  /** Planned (`future`) spend not yet made; drawn hatched. */
  committed: number;
  net: number;
};

const COMMITTED_COLOR = "var(--chart-6)";

/**
 * Net spend bucketed by calendar month — the "cadence" lens over the filtered
 * set, sourced from `expense.analytics`'s server-side `monthly` aggregate
 * (grouped SQL sums), not a client-side reduction over a raw expense fetch.
 * Recurring installments (a hotel payment N/11, a recurring subscription) and
 * seasonal rhythm show up as a repeating pattern across the x-axis in a way a
 * flat total or a cumulative curve can't surface.
 *
 * Each bar stacks the settled part (`actual - credits`) under the committed
 * part, which is hatched: planned spend is not money that has left yet. The
 * two always add to the server's `net`.
 *
 * Expenses are real-world negative sometimes (refunds, a large family
 * contribution) — a month's *net* can legitimately be negative, so it is
 * never filtered out; it renders as a bar below the zero line, colored
 * distinctly from positive spend.
 */
export function MonthlySpend({
  monthly,
  compact = false,
}: {
  monthly: ExpenseMonthlyAggregate[];
  /** Home dashboards need the same honest aggregate in a shorter, quieter frame. */
  compact?: boolean;
}) {
  const data = useMemo(
    (): MonthDatum[] =>
      monthly.map((row) => ({
        month: row.month,
        label: monthLabel(row.month),
        settled: row.net - row.committed,
        committed: row.committed,
        net: row.net,
      })),
    [monthly],
  );

  if (data.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={CalendarDotsIcon}
        message="No dated expense data."
      />
    );
  }

  // Thin the month axis to ~12 labels — every bar labeled overlaps once the
  // range spans years.
  const stride = Math.ceil(data.length / 12);
  const monthTicks = data
    .map((d) => d.label)
    .filter((_, i) => i % stride === 0);

  // On a dashboard this chart sits beside other panels, so every bar in the
  // accent made the accent mean nothing. Compact mode paints the quiet ramp and
  // spends the accent on the single current month — which is also the figure
  // the card headlines. The full-page chart is its own page's subject and
  // keeps the accent.
  const currentMonth = data.at(-1)?.month;
  const settledColor = (d: MonthDatum) => {
    if (d.settled < 0) return "var(--chart-negative)";
    if (!compact) return "var(--chart-1)";
    return d.month === currentMonth ? "var(--chart-1)" : "var(--chart-2)";
  };
  const hasCommitted = data.some((d) => d.committed !== 0);

  return (
    <NivoChartCard
      rows={[...data].reverse().map((d) => ({
        key: d.month,
        label: d.label,
        value: d.net,
        color: settledColor(d),
        detail:
          d.committed !== 0
            ? `${formatCurrency(d.committed)} committed`
            : undefined,
      }))}
      rowsLabel="Net spend by month"
      legend={
        hasCommitted ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color="var(--chart-1)" />
              Settled
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color={COMMITTED_COLOR} pattern="hatch" />
              Committed (planned)
            </span>
          </p>
        ) : null
      }
    >
      <div className={compact ? "h-40" : "h-[300px]"}>
        <ResponsiveBar
          data={data}
          keys={["settled", "committed"]}
          indexBy="label"
          margin={
            compact
              ? { top: 8, right: 8, bottom: 28, left: 46 }
              : { top: 10, right: 20, bottom: 50, left: 70 }
          }
          padding={0.3}
          colors={({ id, data: d }) =>
            id === "committed" ? COMMITTED_COLOR : settledColor(d)
          }
          {...sunroomHatchDefs([
            { key: "committed", color: COMMITTED_COLOR, pattern: "hatch" },
          ])}
          {...nivoBarChrome}
          axisBottom={{
            tickSize: 0,
            tickPadding: compact ? 5 : 8,
            tickRotation: compact ? 0 : -45,
            tickValues: monthTicks,
          }}
          axisLeft={nivoCurrencyAxis}
          // Per-bar value labels collide on narrow bars; the tooltip carries
          // the exact figure on hover, and ⇄ Rows lists every month.
          enableLabel={false}
          enableGridX={false}
          enableGridY
          tooltip={({ data: d }) => (
            <ChartTooltip>
              <div className="mb-0.5 font-medium">{d.label}</div>
              <div>
                Net{" "}
                <strong
                  style={{
                    color:
                      d.net < 0 ? "var(--chart-negative)" : "var(--chart-1)",
                  }}
                >
                  {formatCurrency(d.net)}
                </strong>
              </div>
              {d.committed !== 0 ? (
                <div className="text-muted-foreground">
                  incl. <strong>{formatCurrency(d.committed)}</strong> committed
                </div>
              ) : null}
            </ChartTooltip>
          )}
          theme={nivoChartTheme}
        />
      </div>
    </NivoChartCard>
  );
}
