import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  CohortBars,
  CohortSpark,
  fillMonths,
} from "~/domains/plot/ui/month-cohorts";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { householdLocalDate } from "~/lib/household-date";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { InventoryIcon } from "~/ui/icons/inventory.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

/** One month-added group of current stock (`inventory.insights`). */
interface Cohort {
  month: string;
  entries: number;
  valuation: number | null;
  unvalued: number;
  lastUnit: number;
}

export function stockTotals(rows: readonly Cohort[]) {
  let entries = 0;
  let valuation = 0;
  let unvalued = 0;
  let lastUnit = 0;
  for (const row of rows) {
    entries += row.entries;
    valuation += row.valuation ?? 0;
    unvalued += row.unvalued;
    lastUnit += row.lastUnit;
  }
  return { entries, valuation, unvalued, lastUnit };
}

/**
 * Current stock grouped by the month each entry was added. Repricing, use
 * and moves change these groups, so nothing here reads as a past balance.
 */
export function StockCohorts() {
  const query = useQuery(inventory.insights.queryOptions({}));
  const through = householdLocalDate().slice(0, 7);
  const filled = useMemo(
    () => fillMonths(query.data ?? [], through),
    [query.data, through],
  );
  const totals = useMemo(() => stockTotals(query.data ?? []), [query.data]);
  const series = useMemo(
    () => ({
      valuation: filled.rows.map((row) => row?.valuation ?? null),
      entries: filled.rows.map((row) => row?.entries ?? 0),
      unvalued: filled.rows.map((row) => row?.unvalued ?? 0),
      lastUnit: filled.rows.map((row) => row?.lastUnit ?? 0),
    }),
    [filled],
  );
  if (query.isError)
    return (
      <ErrorDisplay
        error={query.error}
        title="the stock summary"
        onRetry={() => void query.refetch()}
      />
    );
  const { months } = filled;
  const spark = (
    values: readonly (number | null)[],
    label: string,
    format: (value: number) => string,
  ) => (
    <CohortSpark
      months={months}
      values={values}
      through={through}
      label={label + " by month added, last 12 months"}
      format={format}
    />
  );
  const money = (value: number) => formatCurrency(value);
  const count = (value: number) => formatCount(value);
  const items: KeyNumber[] = query.data
    ? [
        {
          id: "valuation",
          label: "Stock value",
          icon: MoneyIcon,
          money: true,
          value: formatCurrency(totals.valuation),
          context:
            totals.unvalued > 0
              ? `Excludes ${formatCount(totals.unvalued)} unvalued`
              : "Every entry valued",
          spark: spark(series.valuation, "Stock value", money),
        },
        {
          id: "entries",
          label: "Stock entries",
          icon: InventoryIcon,
          value: formatCount(totals.entries),
          context: "In stock now",
          spark: spark(series.entries, "Stock entries", count),
        },
        {
          id: "unvalued",
          label: "Unvalued",
          icon: UnknownIcon,
          value: formatCount(totals.unvalued),
          context:
            totals.entries > 0
              ? `${formatPercent(totals.unvalued / totals.entries)} of entries`
              : undefined,
          spark: spark(series.unvalued, "Unvalued entries", count),
        },
        {
          id: "single-unit",
          label: "Single units",
          icon: InventoryIcon,
          value: formatCount(totals.lastUnit),
          context: "Counted as 1 each · no reorder levels",
          spark: spark(series.lastUnit, "Single-unit entries", count),
        },
      ]
    : [];
  return (
    <SeriesCursorProvider periods={months}>
      <Stack gap="md">
        <KeyNumbers
          layout="strip"
          label="Stock summary"
          items={items}
          loadingCount={query.isPending ? 4 : undefined}
        />
        {months.length > 0 && (
          <Section
            headingAs="h2"
            className="rounded-sheet border border-border bg-sheet px-3 py-3"
            title="Stock value by month added"
            caption="Current stock grouped by when each entry was added. Repricing, use and moves change these groups, so they are not past balances."
          >
            <CohortBars
              months={months}
              values={series.valuation}
              through={through}
              label="Current stock value by month added"
              format={money}
              total={`${formatCurrency(totals.valuation)} in ${formatCount(totals.entries)} entries`}
              detail={(i) => {
                const row = filled.rows[i];
                if (!row) return "none still in stock";
                return (
                  `${formatCount(row.entries)} entries` +
                  (row.unvalued
                    ? ` · ${formatCount(row.unvalued)} unvalued`
                    : "")
                );
              }}
            />
          </Section>
        )}
      </Stack>
    </SeriesCursorProvider>
  );
}
