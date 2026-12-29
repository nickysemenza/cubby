import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { addSuggested } from "~/domains/expense/ui/suggested-spend";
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
  /** The part of `netCents` whose category is only an AI suggestion. */
  suggestedCents?: number;
  /** Expenses whose leaf ProductCategory's configured SPC matches the booked column. */
  matchedCount: number;
  /** Expenses whose leaf ProductCategory has a configured SPC that differs from the booked column. */
  divergedCount: number;
  /** Expenses whose leaf ProductCategory has no configured SPC (unmapped/blocked). */
  unmappedCount: number;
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
    existing.suggestedCents = addSuggested(
      existing.suggestedCents,
      delta.suggestedCents,
    );
    existing.matchedCount += delta.matchedCount;
    existing.divergedCount += delta.divergedCount;
    existing.unmappedCount += delta.unmappedCount;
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

interface AnalyzeCellLike {
  rowKey: string;
  columnKey?: string | null;
  current: {
    net: number;
    count: number;
    unpricedCount: number;
    suggestedNet?: number;
  };
}

const suggestedCentsOf = ({ current }: AnalyzeCellLike) =>
  current.suggestedNet === undefined
    ? undefined
    : Math.round(current.suggestedNet * 100);

interface RollupProductNode {
  id: string;
  parentId?: string | null;
  effectiveSpendingCategoryId: string | null;
}

interface RollupSpendingNode {
  id: string;
  parentId?: string | null;
}

export function rollupCategoryMatrixCells(input: {
  products: ReadonlyMap<string, RollupProductNode>;
  spendings: ReadonlyMap<string, RollupSpendingNode>;
  cells: readonly AnalyzeCellLike[];
  isSpendingDescendant: (
    id: string | null | undefined,
    ancestorId: string,
  ) => boolean;
  spendingRootOf: (id: string) => string;
}) {
  const { products, spendings, cells, isSpendingDescendant, spendingRootOf } =
    input;
  const directProductMetrics = new Map<string, CategoryCellMetric>();
  const productSubtreeMetrics = new Map<string, CategoryCellMetric>();
  const splitsByProduct = new Map<string, Map<string, CategoryCellMetric>>();
  const rootSplitsByProduct = new Map<
    string,
    Map<string, CategoryCellMetric>
  >();
  const spendingColumnTotals = new Map<string, CategoryCellMetric>();
  const spendingRootTotals = new Map<string, CategoryCellMetric>();

  for (const cell of cells) {
    if (cell.rowKey.startsWith("__") || !products.has(cell.rowKey)) continue;
    const rawCol = cell.columnKey;
    const isLiveSpc = Boolean(rawCol && spendings.has(rawCol));
    const colKey = isLiveSpc ? (rawCol as string) : UNCATEGORIZED_SPENDING_KEY;
    const rootKey = isLiveSpc
      ? spendingRootOf(rawCol as string)
      : UNCATEGORIZED_SPENDING_KEY;
    const leafEffSpcId =
      products.get(cell.rowKey)?.effectiveSpendingCategoryId ?? null;
    const isLeafMatch = Boolean(
      isLiveSpc &&
      leafEffSpcId &&
      (isSpendingDescendant(colKey, leafEffSpcId) ||
        isSpendingDescendant(leafEffSpcId, colKey)),
    );

    const delta: CategoryCellMetric = {
      netCents: Math.round(cell.current.net * 100),
      count: cell.current.count,
      unpricedCount: cell.current.unpricedCount,
      suggestedCents: suggestedCentsOf(cell),
      matchedCount: isLeafMatch ? cell.current.count : 0,
      divergedCount: !isLeafMatch && leafEffSpcId ? cell.current.count : 0,
      unmappedCount: !leafEffSpcId ? cell.current.count : 0,
    };

    addMetric(directProductMetrics, cell.rowKey, delta);
    addMetric(spendingColumnTotals, colKey, delta);
    addMetric(spendingRootTotals, rootKey, delta);

    const seenCat = new Set<string>();
    let catCursor: string | null | undefined = cell.rowKey;
    while (catCursor && !seenCat.has(catCursor)) {
      seenCat.add(catCursor);
      addMetric(productSubtreeMetrics, catCursor, delta);
      addNestedMetric(splitsByProduct, catCursor, colKey, delta);
      addNestedMetric(rootSplitsByProduct, catCursor, rootKey, delta);
      catCursor = products.get(catCursor)?.parentId;
    }
  }

  return {
    directProductMetrics,
    productSubtreeMetrics,
    splitsByProduct,
    rootSplitsByProduct,
    spendingColumnTotals,
    spendingRootTotals,
  };
}

function rollupSpendingSubtreeMetrics(
  spendingById: ReadonlyMap<string, SpendingCategoryRow>,
  cells: readonly AnalyzeCellLike[],
) {
  const spendingSubtreeMetrics = new Map<string, CategoryCellMetric>();
  for (const cell of cells) {
    if (!spendingById.has(cell.rowKey)) continue;
    const delta: CategoryCellMetric = {
      netCents: Math.round(cell.current.net * 100),
      count: cell.current.count,
      unpricedCount: cell.current.unpricedCount,
      suggestedCents: suggestedCentsOf(cell),
      matchedCount: 0,
      divergedCount: 0,
      unmappedCount: 0,
    };
    const seen = new Set<string>();
    let cursor: string | null | undefined = cell.rowKey;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      addMetric(spendingSubtreeMetrics, cursor, delta);
      cursor = spendingById.get(cursor)?.parentId;
    }
  }
  return spendingSubtreeMetrics;
}

function computeMappedProductsBySpending(
  spendingRows: readonly SpendingCategoryRow[],
  productRows: readonly ProductCategoryRow[],
  directProductCounts: ReadonlyMap<string, number>,
  isSpendingDescendant: (
    id: string | null | undefined,
    ancestorId: string,
  ) => boolean,
) {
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
      roots.push(cat.id);
      totalProducts += directProductCounts.get(cat.id) ?? 0;
    }
    mappedCatRootsBySpending.set(spc.id, roots);
    productCountBySpending.set(spc.id, totalProducts);
  }

  return { mappedCatRootsBySpending, productCountBySpending };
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

    const spendingSubtreeMetrics =
      spendingRollupQuery.data?.status === "ready"
        ? rollupSpendingSubtreeMetrics(
            spendingById,
            spendingRollupQuery.data.cells,
          )
        : new Map<string, CategoryCellMetric>();

    const rollupProducts = new Map<string, RollupProductNode>(
      productRows.map((row) => [
        row.id,
        {
          id: row.id,
          parentId: row.parentId ?? null,
          effectiveSpendingCategoryId:
            row.spendingCategoryMapping?.category?.id ?? null,
        },
      ]),
    );

    const {
      directProductMetrics,
      productSubtreeMetrics,
      splitsByProduct,
      rootSplitsByProduct,
      spendingColumnTotals,
      spendingRootTotals,
    } = rollupCategoryMatrixCells({
      products: rollupProducts,
      spendings: spendingById,
      cells: matrixQuery.data?.status === "ready" ? matrixQuery.data.cells : [],
      isSpendingDescendant,
      spendingRootOf,
    });

    // productCount is recursive. Subtract each immediate child's subtree once
    // to count exact category assignments.
    const directProductCounts = new Map(
      productRows.map((cat) => [
        cat.id,
        fieldValueOf(cat.fields.productCount) ?? 0,
      ]),
    );
    for (const cat of productRows) {
      if (!cat.parentId || !directProductCounts.has(cat.parentId)) continue;
      directProductCounts.set(
        cat.parentId,
        (directProductCounts.get(cat.parentId) ?? 0) -
          (fieldValueOf(cat.fields.productCount) ?? 0),
      );
    }

    const { mappedCatRootsBySpending, productCountBySpending } =
      computeMappedProductsBySpending(
        spendingRows,
        productRows,
        directProductCounts,
        isSpendingDescendant,
      );

    /** Direct or descendant spend landed in a different SPC than its configured mapping. */
    const hasSpendDivergence = (catId: string): boolean => {
      const splits = splitsByProduct.get(catId);
      if (!splits) return false;
      for (const metric of splits.values()) {
        if (metric.divergedCount > 0) return true;
      }
      return false;
    };

    const hasProductGap = (cat: ProductCategoryRow): boolean => {
      if (cat.groupOnly) return false;
      const state = cat.spendingCategoryMapping?.state;
      return !state || state === "unmapped" || state === "blocked";
    };

    const hasSpendingGap = (spc: SpendingCategoryRow): boolean => {
      if (spc.groupOnly) return false;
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
      directProductMetrics,
      productSubtreeMetrics,
      spendingSubtreeMetrics,
      splitsByProduct,
      rootSplitsByProduct,
      spendingColumnTotals,
      spendingRootTotals,
      mappedCatRootsBySpending,
      productCountBySpending,
      directProductCounts,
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
    spendingRollupReady: spendingRollupQuery.data?.status === "ready",
    spendingRollupTooLarge: spendingRollupQuery.data?.status === "too_large",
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
