import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { getDaysInMonth, parseISO } from "date-fns";
import { useMemo } from "react";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QuerySection } from "~/ui/primitives/query-section";
import {
  DomainDot,
  SunroomSheet,
  Tray,
  TrayHeader,
  TrayTitle,
} from "~/ui/surfaces/sunroom";

import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeRowsLoading } from "./home-list";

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

/**
 * Six complete/current calendar months of recorded household spend. This is a
 * focused home read over the ledger's existing SQL aggregate, never a second
 * client-side total and never Purchase.statedTotal. The KPI strip and the
 * Monthly spend tray share it.
 */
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

/**
 * The month's pace against the household's own recent months: the average net
 * of the prior months that recorded any spend, prorated to today's day of the
 * month. No budget is invented; with no prior month there is no pace.
 */
function spendPace(monthly: ExpenseMonthlyAggregate[], today: string) {
  const current = monthly.at(-1);
  const prior = monthly.slice(0, -1).filter((row) => row.count > 0);
  if (!current || prior.length === 0) return null;
  const average = prior.reduce((sum, row) => sum + row.net, 0) / prior.length;
  if (average <= 0) return null;
  const date = parseISO(today);
  const elapsed = date.getDate() / getDaysInMonth(date);
  const expected = average * elapsed;
  return {
    average,
    priorMonths: prior.length,
    elapsed,
    expected,
    delta: expected > 0 ? (current.net - expected) / expected : 0,
  };
}

/** Home's Monthly spend tray: this month's net, its pace, and recent months. */
export function HomeMoney({ asOf }: { asOf: HomeAsOfWindow }) {
  return (
    <Tray aria-labelledby="today-money">
      <TrayHeader>
        <TrayTitle id="today-money">
          <DomainDot domain="finance" />
          Monthly spend
        </TrayTitle>
        <Button
          size="sm"
          variant="ghost"
          nativeButton={false}
          render={<Link to="/finance/expenses" />}
        >
          Charts ⇄ Rows →
        </Button>
      </TrayHeader>
      <SunroomSheet className="px-3.5 py-3">
        <QuerySection
          title="recorded spend"
          fallback={<HomeRowsLoading label="Loading recorded spend" />}
        >
          <RecordedSpend asOf={asOf} />
        </QuerySection>
      </SunroomSheet>
    </Tray>
  );
}

function RecordedSpend({ asOf }: { asOf: HomeAsOfWindow }) {
  const { query, monthly } = useRecordedSpend(asOf);
  const current = monthly.at(-1);
  if (query.data.length === 0 || !current)
    return (
      <EmptyState size="inline">
        No recorded expenses in the last six months.
      </EmptyState>
    );
  const pace = spendPace(monthly, asOf.meals.from);
  const scale = pace ? Math.max(pace.average, current.net, 1) : 1;
  const settled = Math.max(0, current.net - current.committed);
  const committed = Math.max(0, current.committed);
  const ahead = pace !== null && pace.delta > 0;
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <div>
          <div className="font-mono text-[1.75rem] leading-none font-normal tracking-[-0.03em] text-foreground-strong tabular-nums">
            {formatCurrency(current.net)}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {formatCalendarDay(`${current.month}-01`, "monthShort")} to date ·{" "}
            {formatCount(current.count)}{" "}
            {current.count === 1 ? "expense" : "expenses"}
          </div>
        </div>
        {pace ? (
          <span
            className={cn(
              "rounded-full px-2 py-0.5 font-mono text-xs font-semibold tabular-nums",
              ahead
                ? "bg-urgency-surface text-urgency"
                : "bg-positive-surface text-positive",
            )}
          >
            {ahead ? "+" : "−"}
            {Math.abs(Math.round(pace.delta * 100))}% vs pace
          </span>
        ) : null}
      </div>
      {pace ? (
        <>
          <div
            aria-hidden="true"
            className="relative h-2.5 overflow-hidden rounded-full bg-well"
          >
            <span
              className="absolute inset-y-0 left-0 bg-domain-finance"
              style={{ width: `${Math.min(100, (settled / scale) * 100)}%` }}
            />
            {committed > 0 ? (
              <span
                className="absolute inset-y-0 border-l border-card"
                style={{
                  left: `${Math.min(100, (settled / scale) * 100)}%`,
                  width: `${Math.min(100, (committed / scale) * 100)}%`,
                  backgroundColor: "var(--card)",
                  backgroundImage:
                    "repeating-linear-gradient(-45deg, var(--brand-domain-finance) 0 2px, transparent 2px 5px)",
                }}
              />
            ) : null}
            <span
              aria-hidden="true"
              className="absolute -inset-y-0.5 w-0.5 rounded-full bg-foreground-strong"
              style={{
                left: `${Math.min(100, (pace.expected / scale) * 100)}%`,
              }}
            />
          </div>
          <p className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
            <span>
              Pace {formatCurrency(pace.expected)} by today · average{" "}
              {formatCurrency(pace.average)} over {pace.priorMonths}{" "}
              {pace.priorMonths === 1 ? "month" : "months"}
            </span>
            {committed > 0 ? (
              <span className="font-mono tabular-nums">
                {formatCurrency(committed)} committed
              </span>
            ) : null}
          </p>
        </>
      ) : null}
      <ul
        aria-label="Recorded spend by month"
        className="grid grid-cols-5 gap-1 border-t border-hairline-soft pt-2"
      >
        {monthly
          .slice(0, -1)
          .reverse()
          .map((row) => (
            <li key={row.month} className="min-w-0 text-center">
              <div className="text-2xs text-muted-foreground">
                {formatCalendarDay(`${row.month}-01`, "monthShort")}
              </div>
              <div
                className={cn(
                  "truncate font-mono text-xs tabular-nums",
                  row.net < 0 ? "text-chart-negative" : "text-foreground",
                )}
              >
                {formatCurrency(row.net, 0)}
              </div>
            </li>
          ))}
      </ul>
    </div>
  );
}
