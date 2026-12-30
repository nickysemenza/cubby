import type { ExpenseFilters } from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { RecordChartLabel } from "~/entity/components/record-labels";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCurrency } from "~/lib/number-format";
import { RankedBarBreakdown } from "~/ui/data-ink/kit";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { SpendingCategoryIcon } from "~/ui/icons/spending-category.gen";

import { SuggestedCategoriesNote } from "../suggested-spend";

/** Unresolved buckets read as gaps in the record, not as a category. */
const UNRESOLVED = new Set(["uncategorized", "unclassified"]);

/**
 * Net spend per root Spending Category from `expense.analyze`'s root
 * roll-up, so the bars (Uncategorized and Unclassified included) total the
 * filtered net. A bar opens the Ledger at that bucket's own filter.
 */
export function SpendingCategoryBreakdown({
  filters,
  onOpenLedger,
}: {
  filters: ExpenseFilters;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const hydrated = useHydrated();
  const query = useQuery(
    expense.analyze.queryOptions({
      filters,
      rowDimension: "spendingCategory",
      spendingCategoryRollup: "root",
      comparison: "none",
    }),
  );
  const data = hydrated ? query.data : undefined;
  const ready = data?.status === "ready" ? data : undefined;
  const rows = useMemo(
    () =>
      ready
        ? ready.rows.map((row) => {
            const total = ready.cells.find(
              (cell) => cell.rowKey === row.key,
            )?.current;
            return {
              key: row.key,
              label: row.label,
              emoji: row.emoji ?? null,
              net: total?.net ?? 0,
              suggestedNet: total?.suggestedNet,
            };
          })
        : [],
    [ready],
  );
  const filterByKey = useMemo(
    () => new Map(ready?.rows.map((row) => [row.key, row.filter]) ?? []),
    [ready],
  );
  // Ledger has one category predicate. An existing descendant selection
  // cannot be combined with a different root bucket without widening it.
  const categoryScoped = Boolean(
    filters.spendingCategoryId?.length ||
    filters.spendingCategoryPresenceFilter,
  );
  const visualization = visualizationState({
    data,
    isLoading: !hydrated || query.isLoading,
    error: hydrated ? query.error : null,
    empty: rows.length === 0,
    onRetry: () => void query.refetch(),
  });

  if (data?.status === "too_large")
    return (
      <Visualization
        state={{ status: "empty" }}
        message={`Too many categories to chart (over ${data.limit}).`}
      />
    );

  const ranked = [...rows].sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
  const summary = `Net spend by root spending category: ${ranked
    .slice(0, 5)
    .map((row) => `${row.label} ${formatCurrency(row.net)}`)
    .join(", ")}`;

  return (
    <Visualization
      state={visualization}
      icon={SpendingCategoryIcon}
      message="No spending to break down."
    >
      <RankedBarBreakdown
        data={rows}
        valueKey="net"
        labelKey="label"
        idKey="key"
        topN={14}
        margin={{ top: 10, right: 40, bottom: 32, left: 180 }}
        color={(row) =>
          row.net < 0
            ? "var(--positive)"
            : UNRESOLVED.has(row.key)
              ? "var(--chart-neutral)"
              : "var(--brand-domain-finance)"
        }
        pattern={(row) => (UNRESOLVED.has(row.key) ? "hatch" : undefined)}
        formatAxisLabel={(row) =>
          row.emoji ? `${row.emoji} ${row.label}` : row.label
        }
        renderLabel={(row) => (
          <RecordChartLabel
            entity="spendingCategory"
            identity={{ name: row.label, emoji: row.emoji }}
          />
        )}
        onClick={
          categoryScoped
            ? undefined
            : (row) => {
                const filter = filterByKey.get(row.key);
                if (filter) onOpenLedger(filter);
              }
        }
        summary={summary}
        emptyIcon={SpendingCategoryIcon}
        emptyTitle="No spending to break down."
      />
      <SuggestedCategoriesNote
        categories={ranked.map(({ label, suggestedNet }) => ({
          label,
          amount: suggestedNet,
        }))}
      />
    </Visualization>
  );
}
