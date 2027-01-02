import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";

interface CategoryAnalyzeCellLike {
  rowKey: string;
  columnKey?: string | null;
  current: {
    net: number;
    count: number;
    unpricedCount: number;
    suggestedNet?: number;
  };
}

const CATEGORY_FLAT_LIST_INPUT = {
  filters: {},
  nesting: { scope: "flat" as const },
  pagination: { pageIndex: 0, pageSize: 500 },
} as const;

export function walkCategorySubtreeCells(
  parents: ReadonlyMap<string, string | null | undefined>,
  cells: readonly CategoryAnalyzeCellLike[],
  onAncestor: (
    ancestorId: string,
    cell: CategoryAnalyzeCellLike,
    amountCents: number,
    suggestedCents: number | undefined,
  ) => void,
) {
  for (const cell of cells) {
    // Remainders remain in the report and Ledger, outside the category tree.
    if (cell.rowKey.startsWith("__") || !parents.has(cell.rowKey)) continue;
    const amountCents = Math.round(cell.current.net * 100);
    const suggestedCents =
      cell.current.suggestedNet === undefined
        ? undefined
        : Math.round(cell.current.suggestedNet * 100);
    const visited = new Set<string>();
    let id: string | null | undefined = cell.rowKey;
    while (id && !visited.has(id)) {
      visited.add(id);
      onAncestor(id, cell, amountCents, suggestedCents);
      id = parents.get(id);
    }
  }
}

/** One allocation read plus a bounded ancestry roster; never one report per row. */
export function useCategorySpending<
  E extends "productCategory" | "spendingCategory",
>(entity: E) {
  const taxonomy = useAllEntityRecords(entity, CATEGORY_FLAT_LIST_INPUT);
  const analysisInput = useMemo(
    () => ({
      filters: {},
      rowDimension: entity,
      spendingCategoryRollup: "none" as const,
    }),
    [entity],
  );
  const analysis = useQuery(expense.analyze.queryOptions(analysisInput));
  const totals = useMemo(() => {
    const cents = new Map<string, number>();
    const suggestedCents = new Map<string, number>();
    const incomplete = new Set<string>();
    const unpricedCounts = new Map<string, number>();
    if (
      analysis.data?.status !== "ready" ||
      taxonomy.isLoading ||
      taxonomy.error
    )
      return null;
    const parents = new Map<string, string | null | undefined>(
      taxonomy.records.map((row) => [row.id, row.parentId]),
    );
    walkCategorySubtreeCells(
      parents,
      analysis.data.cells,
      (id, cell, amountCents, suggestedAmountCents) => {
        cents.set(id, (cents.get(id) ?? 0) + amountCents);
        if (suggestedAmountCents !== undefined)
          suggestedCents.set(
            id,
            (suggestedCents.get(id) ?? 0) + suggestedAmountCents,
          );
        if (cell.current.unpricedCount > 0) {
          incomplete.add(id);
          unpricedCounts.set(
            id,
            (unpricedCounts.get(id) ?? 0) + cell.current.unpricedCount,
          );
        }
      },
    );
    return { cents, suggestedCents, incomplete, unpricedCounts };
  }, [analysis.data, taxonomy.records, taxonomy.isLoading, taxonomy.error]);
  return {
    totals,
    records: taxonomy.records,
    isLoading: taxonomy.isLoading || analysis.isPending,
    error: analysis.error ?? taxonomy.error,
    status: analysis.data?.status,
    refetch: () => Promise.all([analysis.refetch(), taxonomy.refetch()]),
  };
}
