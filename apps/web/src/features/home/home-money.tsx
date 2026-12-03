import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useId, useMemo } from "react";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { EmptyState } from "~/ui/feedback/empty-state";
import { QuerySection } from "~/ui/feedback/query-section";
import { Section } from "~/ui/layout/section";
import { CurrencyValue } from "~/ui/values/currency-value";

import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeLedgerLine, HomeList, HomeRowsLoading } from "./home-list";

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

function describeRecordedSpendChange(
  current: ExpenseMonthlyAggregate | undefined,
  previous: ExpenseMonthlyAggregate | undefined,
) {
  if (!current) return "No current month-to-date total.";
  if (!previous) {
    return `${formatCurrency(current.net)} month-to-date; no prior calendar month to compare.`;
  }
  return `${formatCurrency(current.net)} month-to-date; prior calendar month was ${formatCurrency(previous.net)}.`;
}

/**
 * Six complete/current calendar months of recorded household spend. This is a
 * focused home read over the ledger's existing SQL aggregate, never a second
 * client-side total and never Purchase.statedTotal. The strip and the rail
 * share it.
 */
export function useRecordedSpend(asOf: HomeAsOfWindow) {
  const query = useSuspenseQuery(
    expense.monthlySummary.queryOptions(asOf.spend.filters),
  );
  const monthly = useMemo(
    () => fillRecordedSpendMonths(query.data, asOf.spend.months),
    [asOf.spend.months, query.data],
  );
  return { query, monthly };
}

/** Home's Money rail: each recent month's recorded spend, newest first. */
export function HomeMoney({ asOf }: { asOf: HomeAsOfWindow }) {
  return (
    <Section
      title="Money"
      headingAs="h2"
      ruled
      actions={<Link to="/finance/expenses">Ledger</Link>}
    >
      <QuerySection
        title="recorded spend"
        fallback={<HomeRowsLoading label="Loading recorded spend" />}
      >
        <RecordedSpendMonths asOf={asOf} />
      </QuerySection>
    </Section>
  );
}

function RecordedSpendMonths({ asOf }: { asOf: HomeAsOfWindow }) {
  const summaryId = useId();
  const { query, monthly } = useRecordedSpend(asOf);
  const current = monthly.at(-1);
  if (query.data.length === 0)
    return (
      <EmptyState size="inline" className="mt-2">
        No recorded expenses in the last six months.
      </EmptyState>
    );
  return (
    <>
      <p id={summaryId} className="sr-only">
        {describeRecordedSpendChange(current, monthly.at(-2))} Recorded expenses
        only.
      </p>
      <HomeList label="Recorded spend by month">
        {[...monthly].reverse().map((row) => {
          const isCurrent = row.month === current?.month;
          return (
            <HomeLedgerLine
              key={row.month}
              name={formatCalendarDay(`${row.month}-01`, "monthShort")}
              digest={
                isCurrent
                  ? "This month"
                  : row.count > 0
                    ? `${formatCount(row.count)} expenses`
                    : ""
              }
              figure={
                <CurrencyValue
                  value={row.net}
                  // A credit month keeps its sign tone.
                  className={cn(
                    "font-mono",
                    isCurrent && "font-semibold text-foreground-strong",
                  )}
                />
              }
            />
          );
        })}
      </HomeList>
    </>
  );
}
