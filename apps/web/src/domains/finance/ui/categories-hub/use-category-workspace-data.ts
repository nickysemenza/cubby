import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";

export type ProductCategoryRow = ListRowOf<"productCategory">;
export type SpendingCategoryRow = ListRowOf<"spendingCategory">;

export const UNCATEGORIZED_SPENDING_KEY = "__uncategorized__";

export interface CategoryCellMetric {
  netCents: number;
  count: number;
  unpricedCount: number;
}

function addMetric(
  target: Map<string, CategoryCellMetric>,
  key: string,
  delta: CategoryCellMetric,
) {
  const existing = target.get(key);
  if (existing) {
    existing.netCents += delta.netCents;
    existing.count += delta.count;
    existing.unpricedCount += delta.unpricedCount;
  } else {
    target.set(key, { ...delta });
  }
}

function addNestedMetric(
  outer: Map<string, Map<string, CategoryCellMetric>>,
  outerKey: string,
  innerKey: string,
  delta: CategoryCellMetric,
) {
  let inner = outer.get(outerKey);
  if (!inner) {
    inner = new Map();
    outer.set(outerKey, inner);
  }
  addMetric(inner, innerKey, delta);
}

/**
 * Shared read model for the unified Categories hub (Tree Sheet + Matrix):
 * loads both category hierarchies once plus a single 2D `expense.analyze`
 * cross-tab (`productCategory × spendingCategory`) and rolls up subtree net,
 * expense counts, product counts, mapping divergences, and policy gaps.
 */
export function useCategoryWorkspaceData() {
  const listInput = useMemo(
    () => ({
      filters: {},
      nesting: { scope: "flat" as const },
      pagination: { pageIndex: 0, pageSize: 500 },
    }),
    [],
  );

  const productCategoriesQuery = useAllEntityRecords(
    "productCategory",
    listInput,
  );
  const spendingCategoriesQuery = useAllEntityRecords(
    "spendingCategory",
    listInput,
  );

  const matrixQuery = useQuery(
    expense.analyze.queryOptions({
      filters: {},
      rowDimension: "productCategory",
      columnDimension: "spendingCategory",
      spendingCategoryRollup: "none",
    }),
  );

  // One-dimensional spending category rollup catches expenses with no Product
  // (e.g. Dining Out, rides, services) so Spending Category totals stay exact.
  const spendingRollupQuery = useQuery(
    expense.analyze.queryOptions({
      filters: {},
      rowDimension: "spendingCategory",
      spendingCategoryRollup: "none",
    }),
  );

  const computed = useMemo(() => {
    const productRows = productCategoriesQuery.records;
    const spendingRows = spendingCategoriesQuery.records;

    const productById = new Map<string, ProductCategoryRow>(
      productRows.map((row) => [row.id, row]),
    );
    const spendingById = new Map<string, SpendingCategoryRow>(
      spendingRows.map((row) => [row.id, row]),
    );

    const isSpendingDescendant = (
      id: string | null | undefined,
      ancestorId: string,
    ): boolean => {
      const seen = new Set<string>();
      let cursor = id ?? null;
      while (cursor && !seen.has(cursor)) {
        if (cursor === ancestorId) return true;
        seen.add(cursor);
        cursor = spendingById.get(cursor)?.parentId ?? null;
      }
      return false;
    };

    const spendingRootOf = (id: string): string => {
      const seen = new Set<string>();
      let cursor = id;
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const parentId = spendingById.get(cursor)?.parentId;
        if (!parentId || !spendingById.has(parentId)) return cursor;
        cursor = parentId;
      }
      return id;
    };

    const spendingRoots = spendingRows
      .filter((row) => !row.parentId || !spendingById.has(row.parentId))
      .toSorted((a, b) => a.name.localeCompare(b.name));

    const productSubtreeMetrics = new Map<string, CategoryCellMetric>();
    const spendingSubtreeMetrics = new Map<string, CategoryCellMetric>();
    /** Subtree-rolled `CAT- -> (SPC- -> metric)` allocation map. */
    const splitsByProduct = new Map<string, Map<string, CategoryCellMetric>>();
    /** Subtree-rolled `CAT- -> (root SPC- -> metric)` allocation map. */
    const rootSplitsByProduct = new Map<
      string,
      Map<string, CategoryCellMetric>
    >();
    const spendingColumnTotals = new Map<string, CategoryCellMetric>();
    const spendingRootTotals = new Map<string, CategoryCellMetric>();

    if (spendingRollupQuery.data?.status === "ready") {
      for (const cell of spendingRollupQuery.data.cells) {
        if (!spendingById.has(cell.rowKey)) continue;
        const delta: CategoryCellMetric = {
          netCents: Math.round(cell.current.net * 100),
          count: cell.current.count,
          unpricedCount: cell.current.unpricedCount,
        };
        const seen = new Set<string>();
        let cursor: string | null | undefined = cell.rowKey;
        while (cursor && !seen.has(cursor)) {
          seen.add(cursor);
          addMetric(spendingSubtreeMetrics, cursor, delta);
          cursor = spendingById.get(cursor)?.parentId;
        }
      }
    }

    if (matrixQuery.data?.status === "ready") {
      for (const cell of matrixQuery.data.cells) {
        if (cell.rowKey.startsWith("__") || !productById.has(cell.rowKey))
          continue;
        const rawCol = cell.columnKey;
        const isLiveSpc = Boolean(rawCol && spendingById.has(rawCol));
        const colKey = isLiveSpc
          ? (rawCol as string)
          : UNCATEGORIZED_SPENDING_KEY;
        const rootKey = isLiveSpc
          ? spendingRootOf(rawCol as string)
          : UNCATEGORIZED_SPENDING_KEY;

        const delta: CategoryCellMetric = {
          netCents: Math.round(cell.current.net * 100),
          count: cell.current.count,
          unpricedCount: cell.current.unpricedCount,
        };

        addMetric(spendingColumnTotals, colKey, delta);
        addMetric(spendingRootTotals, rootKey, delta);

        // Roll up each leaf CAT- allocation through its CAT- ancestors.
        const seenCat = new Set<string>();
        let catCursor: string | null | undefined = cell.rowKey;
        while (catCursor && !seenCat.has(catCursor)) {
          seenCat.add(catCursor);
          addMetric(productSubtreeMetrics, catCursor, delta);
          addNestedMetric(splitsByProduct, catCursor, colKey, delta);
          addNestedMetric(rootSplitsByProduct, catCursor, rootKey, delta);
          // Also roll into intermediate SPC ancestors for `splitsByProduct`.
          if (isLiveSpc) {
            const seenSpc = new Set<string>([colKey]);
            let spcParent = spendingById.get(colKey)?.parentId;
            while (spcParent && !seenSpc.has(spcParent)) {
              seenSpc.add(spcParent);
              addNestedMetric(splitsByProduct, catCursor, spcParent, delta);
              spcParent = spendingById.get(spcParent)?.parentId;
            }
          }
          catCursor = productById.get(catCursor)?.parentId;
        }
      }
    }

    // For each SPC-, find the top-most mapped CAT- branches whose effective
    // spending category lands inside that SPC- subtree (for product counts & drill).
    const mappedCatRootsBySpending = new Map<
      string,
      ProductCategoryShortcode[]
    >();
    const productCountBySpending = new Map<string, number>();

    for (const spc of spendingRows) {
      const roots: ProductCategoryShortcode[] = [];
      let totalProducts = 0;
      for (const cat of productRows) {
        const effSpcId = cat.spendingCategoryMapping?.category?.id;
        if (!effSpcId || !isSpendingDescendant(effSpcId, spc.id)) continue;
        const parentEffSpcId = cat.parentId
          ? productById.get(cat.parentId)?.spendingCategoryMapping?.category?.id
          : null;
        if (parentEffSpcId && isSpendingDescendant(parentEffSpcId, spc.id)) {
          continue;
        }
        roots.push(cat.id);
        totalProducts += fieldValueOf(cat.fields.productCount) ?? 0;
      }
      mappedCatRootsBySpending.set(spc.id, roots);
      productCountBySpending.set(spc.id, totalProducts);
    }

    /** Direct or inherited effective SPC differs from where actual spend landed. */
    const hasSpendDivergence = (catId: string): boolean => {
      const cat = productById.get(catId);
      const effSpcId = cat?.spendingCategoryMapping?.category?.id ?? null;
      const splits = splitsByProduct.get(catId);
      if (!splits) return false;
      for (const [colKey, metric] of splits.entries()) {
        if (metric.netCents === 0 && metric.count === 0) continue;
        if (colKey === UNCATEGORIZED_SPENDING_KEY) {
          if (effSpcId) return true;
          continue;
        }
        // Check leaf/booked columns only (skip rolled-up ancestors of the mapped SPC).
        if (!effSpcId) continue;
        const matches =
          isSpendingDescendant(colKey, effSpcId) ||
          isSpendingDescendant(effSpcId, colKey);
        if (!matches) return true;
      }
      return false;
    };

    const hasProductGap = (cat: ProductCategoryRow): boolean => {
      const state = cat.spendingCategoryMapping?.state;
      return !state || state === "unmapped" || state === "blocked";
    };

    const hasSpendingGap = (spc: SpendingCategoryRow): boolean => {
      const itemize = fieldValueOf(spc.fields.itemizationExpectation);
      const prod = fieldValueOf(spc.fields.productExpectation);
      return itemize === "unknown" || prod === "unknown";
    };

    const activeLeafSpendingIds = new Set<string>();
    for (const splits of splitsByProduct.values()) {
      for (const [colKey, metric] of splits.entries()) {
        if (
          colKey !== UNCATEGORIZED_SPENDING_KEY &&
          (metric.netCents !== 0 || metric.count !== 0)
        ) {
          activeLeafSpendingIds.add(colKey);
        }
      }
    }
    const hasUncategorizedMatrixSpend =
      (spendingRootTotals.get(UNCATEGORIZED_SPENDING_KEY)?.count ?? 0) > 0;

    return {
      productRows,
      spendingRows,
      productById,
      spendingById,
      spendingRoots,
      isSpendingDescendant,
      spendingRootOf,
      productSubtreeMetrics,
      spendingSubtreeMetrics,
      splitsByProduct,
      rootSplitsByProduct,
      spendingColumnTotals,
      spendingRootTotals,
      mappedCatRootsBySpending,
      productCountBySpending,
      hasSpendDivergence,
      hasProductGap,
      hasSpendingGap,
      activeLeafSpendingIds,
      hasUncategorizedMatrixSpend,
      scopeNet:
        spendingRollupQuery.data?.status === "ready"
          ? spendingRollupQuery.data.totals.scope.current.net
          : null,
      scopeUnpricedCount:
        spendingRollupQuery.data?.status === "ready"
          ? spendingRollupQuery.data.totals.scope.current.unpricedCount
          : 0,
      tailNet:
        spendingRollupQuery.data?.status === "ready"
          ? spendingRollupQuery.data.reconciliation.tail.current.net
          : null,
    };
  }, [
    productCategoriesQuery.records,
    spendingCategoriesQuery.records,
    matrixQuery.data,
    spendingRollupQuery.data,
  ]);

  const isLoading =
    productCategoriesQuery.isLoading ||
    spendingCategoriesQuery.isLoading ||
    matrixQuery.isPending ||
    spendingRollupQuery.isPending;

  const error =
    productCategoriesQuery.error ??
    spendingCategoriesQuery.error ??
    matrixQuery.error ??
    spendingRollupQuery.error;

  const matrixTooLarge = matrixQuery.data?.status === "too_large";

  return {
    ...computed,
    isLoading,
    error,
    matrixTooLarge,
    refetch: () =>
      Promise.all([
        productCategoriesQuery.refetch(),
        spendingCategoriesQuery.refetch(),
        matrixQuery.refetch(),
        spendingRollupQuery.refetch(),
      ]),
  };
}

export type CategoryWorkspaceData = ReturnType<typeof useCategoryWorkspaceData>;
