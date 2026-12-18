import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo } from "react";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QuerySection } from "~/ui/primitives/query-section";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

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
      action={<Link to="/finance/expenses">Expenses</Link>}
    >
      <SunroomSheet className="px-3 py-2.5">
        <QuerySection
          title="recorded spend"
          fallback={<HomeRowsLoading label="Loading recorded spend" />}
        >
          <RecordedSpend asOf={asOf} />
        </QuerySection>
      </SunroomSheet>
    </TodaySection>
  );
}

function RecordedSpend({ asOf }: { asOf: HomeAsOfWindow }) {
  const { query, monthly } = useRecordedSpend(asOf);
  const current = monthly.at(-1);
  if (query.data.length === 0 || !current)
    return (
      <EmptyState size="inline">
        No recorded expenses in this window.
      </EmptyState>
    );
  const pace = spendPace(query.data, asOf.spend);
  const scale = Math.max(pace.expected ?? 0, current.net, 1);
  const settled = Math.max(0, current.net - current.committed);
  const committed = Math.max(0, current.committed);
  const ahead = pace.delta !== null && pace.delta > 0;
  // Prior months oldest first, so the bars read left to right like a chart.
  const priorMonths = monthly.slice(0, -1);
  const busiest = Math.max(1, ...priorMonths.map((row) => row.net));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-mono text-hero leading-none font-normal tracking-[-0.03em] text-foreground-strong tabular-nums">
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
            className="mt-0.5 shrink-0 font-mono tabular-nums"
          >
            {ahead ? "+" : "−"}
            {Math.abs(Math.round(pace.delta * 100))}% vs pace
          </Badge>
        ) : null}
      </div>
      {pace.expected !== null ? (
        <>
          <div
            aria-hidden="true"
            className="relative h-2 overflow-hidden rounded-full bg-well"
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
      <ul
        aria-label="Recorded spend by month"
        className="grid grid-cols-6 gap-1.5 border-t border-hairline-soft pt-2"
      >
        {priorMonths.map((row) => (
          <li
            key={row.month}
            className="flex min-w-0 flex-col gap-1 text-center"
          >
            {/* Each prior month's net against the busiest one shown. */}
            <span
              aria-hidden="true"
              className="mx-auto flex h-5 w-full max-w-10 items-end border-b border-hairline-soft"
            >
              <span
                className="block w-full rounded-t-[2px] bg-domain-finance/55"
                style={{
                  height: `${row.net > 0 ? Math.max(8, (row.net / busiest) * 100) : 0}%`,
                }}
              />
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="text-2xs text-muted-foreground">
                {formatCalendarDay(`${row.month}-01`, "monthShort")}
              </span>
              <span
                className={cn(
                  "truncate font-mono text-xs tabular-nums",
                  row.net < 0
                    ? "text-chart-negative"
                    : row.net === 0
                      ? "text-muted-foreground"
                      : "text-foreground",
                )}
              >
                {formatCurrency(row.net, 0)}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
