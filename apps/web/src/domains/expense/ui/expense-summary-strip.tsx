import { formatCount, formatCurrency } from "~/lib/number-format";
import { KeyNumbers } from "~/ui/domain/key-numbers";

import {
  type ExpenseSummaryAmounts,
  type ExpenseSummaryBasis,
  expenseSummaryMetrics,
} from "./expense-summary-metrics";

export function ExpenseSummaryStrip({
  summary,
  basis = "ledger",
  loading = false,
}: {
  summary?: ExpenseSummaryAmounts & { count: number };
  basis?: ExpenseSummaryBasis;
  loading?: boolean;
}) {
  const metrics = expenseSummaryMetrics(summary, basis);
  const showsCount = basis !== "project";
  return (
    <KeyNumbers
      layout="strip"
      label="Spend summary"
      loadingCount={metrics.length + (showsCount ? 1 : 0)}
      items={
        loading
          ? []
          : [
              ...metrics.map(({ id, label, amount, missing, tone }) => ({
                id,
                label,
                value:
                  amount === undefined
                    ? (missing ?? "Unavailable")
                    : formatCurrency(amount),
                money: amount !== undefined,
                tone,
              })),
              ...(showsCount
                ? [
                    {
                      id: "count",
                      label: "Count",
                      value:
                        summary?.count !== undefined
                          ? formatCount(summary.count)
                          : "Unavailable",
                    },
                  ]
                : []),
            ]
      }
    />
  );
}
