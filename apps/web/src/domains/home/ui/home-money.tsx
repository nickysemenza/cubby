import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import {
  SeriesCursorProvider,
  cursorIndex,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";
import { EChartBulletBar, EChartSparkLine } from "~/ui/data-ink/spark-echarts";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QuerySection } from "~/ui/primitives/query-section";
import { Panel } from "~/ui/surfaces/panel";

import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeRowsLoading, TodaySection } from "./home-list";
import { spendPace } from "./spend-pace";

function fillRecordedSpendMonths(
  monthly: ExpenseMonthlyAggregate[],
  months: string[],
): ExpenseMonthlyAggregate[] {
  const byMonth = new Map(monthly.map((row) => [row.month, row]));
  return months.map(
    (month) =>
      byMonth.get(month) ?? {
        month,
        actual: 0,
        committed: 0,
        credits: 0,
        net: 0,
        count: 0,
      },
  );
}

function useRecordedSpend(asOf: HomeAsOfWindow) {
  const query = useSuspenseQuery(
    expense.monthlySummary.queryOptions(asOf.spend.filters),
  );
  const monthly = useMemo(
    () => fillRecordedSpendMonths(query.data, asOf.spend.months),
    [asOf.spend.months, query.data],
  );
  return { query, monthly };
}

/** Today's Monthly spend: this month's net, its pace, and recent months. */
export function HomeMoney({ asOf }: { asOf: HomeAsOfWindow }) {
  return (
    <TodaySection
      id="today-money"
      title="Monthly spend"
      domain="finance"
      action={
        // Household spend, so its list opens on everyone, not Mine.
        <Link to="/finance/expenses" search={{ filters: "none" }}>
          Expenses
        </Link>
      }
    >
      <Panel tone="default" flush className="px-3.5 py-3">
        <QuerySection
          title="recorded spend"
          fallback={<HomeRowsLoading label="Loading recorded spend" />}
        >
          <RecordedSpend asOf={asOf} />
        </QuerySection>
      </Panel>
    </TodaySection>
  );
}

function RecordedSpend({ asOf }: { asOf: HomeAsOfWindow }) {
  const { query, monthly } = useRecordedSpend(asOf);
  const current = monthly.at(-1);
  const pace = useMemo(
    () => spendPace(query.data, asOf.spend),
    [asOf.spend, query.data],
  );
  if (query.data.length === 0 || !current)
    return (
      <EmptyState size="inline">
        No recorded expenses in this window.
      </EmptyState>
    );
  const scale = Math.max(pace.expected ?? 0, current.net, 1);
  const settled = Math.max(0, current.net - current.committed);
  const committed = Math.max(0, current.committed);
  const ahead = pace.delta !== null && pace.delta > 0;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-mono text-hero leading-none font-semibold tracking-[-0.03em] text-foreground-strong tabular-nums">
            {formatCurrency(current.net)}
          </div>
          <div className="mt-1.5 text-xs text-muted-foreground">
            {formatCalendarDay(`${current.month}-01`, "monthShort")} to date ·{" "}
            {countLabel(current.count, "expense", { formatted: true })}
          </div>
        </div>
        {pace.delta !== null ? (
          <Badge
            variant={ahead ? "urgency" : "positive"}
            radius="full"
            className="mt-0.5 shrink-0 font-mono tabular-nums"
          >
            {ahead ? "+" : "−"}
            {Math.abs(Math.round(pace.delta * 100))}% vs pace
          </Badge>
        ) : null}
      </div>
      {pace.expected !== null ? (
        <>
          <EChartBulletBar
            actual={settled}
            committed={committed}
            pace={pace.expected}
            max={scale}
            height={14}
            label={`${formatCurrency(settled)} settled${committed > 0 ? `, ${formatCurrency(committed)} committed` : ""}, pace ${formatCurrency(pace.expected)} by today`}
          />
          <p className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
            <span>
              Pace {formatCurrency(pace.expected)} by today · average over{" "}
              {countLabel(pace.priorMonths, "month")}
            </span>
            {committed > 0 ? (
              <span className="font-mono tabular-nums">
                {formatCurrency(committed)} committed
              </span>
            ) : null}
          </p>
        </>
      ) : null}
      <MonthToDatePace pace={pace} />
    </div>
  );
}

/**
 * This month's running total by day against the average running total of
 * the prior recorded months (dashed ghost). Scrubbing names the day.
 */
function MonthToDatePace({ pace }: { pace: ReturnType<typeof spendPace> }) {
  const periods = pace.periods;
  if (periods.length < 2) return null;
  return (
    <SeriesCursorProvider periods={periods}>
      <div className="flex flex-col gap-1 border-t border-hairline-soft pt-2">
        <PaceCaption pace={pace} />
        <EChartSparkLine
          values={pace.values}
          periods={periods}
          reference={pace.reference}
          partialLast
          polarity="expense"
          area
          width="100%"
          height={64}
          label="Running spend this month by day"
          describe={(i) =>
            formatCalendarDay(periods[i] ?? "", "monthDay") +
            ", " +
            formatCurrency(pace.values[i] ?? 0) +
            (pace.reference
              ? ", average " + formatCurrency(pace.reference[i] ?? 0)
              : "") +
            (i === periods.length - 1 ? " · so far" : "")
          }
          formatValue={(v) => formatCurrency(v)}
          className="w-full"
        />
      </div>
    </SeriesCursorProvider>
  );
}

function PaceCaption({ pace }: { pace: ReturnType<typeof spendPace> }) {
  const periods = pace.periods;
  const selection = useSeriesCursor((period) => periods.includes(period));
  const at = cursorIndex(selection, periods);
  const index = at < 0 ? periods.length - 1 : at;
  const day = periods[index];
  const value = pace.values[index] ?? 0;
  const reference = pace.reference?.[index];
  return (
    <p
      aria-live="polite"
      className="flex flex-wrap justify-between gap-x-3 font-mono text-xs text-muted-foreground tabular-nums"
    >
      <span>
        {at < 0
          ? `${formatCalendarDay(periods[0] ?? "", "monthDay")}–${formatCalendarDay(day ?? "", "monthDay")} · so far`
          : formatCalendarDay(day ?? "", "monthDay") +
            (index === periods.length - 1 ? " · so far" : "")}
      </span>
      <span>
        <span className="text-foreground">{formatCurrency(value)}</span>
        {reference != null ? ` · avg ${formatCurrency(reference)}` : ""}
      </span>
    </p>
  );
}
