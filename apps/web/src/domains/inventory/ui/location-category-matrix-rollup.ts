import {
  accumulateMatrixAncestors,
  addMetric,
  findMatrixTreeRootId,
} from "~/ui/data-ink/matrix/matrix-rollup";

export const UNCATEGORIZED_ITEM_KEY = "__uncategorized__";

export interface LocationCategoryMetric {
  entries: number;
  valuationCents: number;
  unvalued: number;
}

interface HierarchyNodeLike {
  id: string;
  parentId?: string | null;
}

interface LocationCategoryCellInput {
  locationId: string;
  productCategoryId: string | null;
  entries: number;
  valuation: number | null;
  unvalued: number;
}

function mergeLocationCategoryMetric(
  existing: LocationCategoryMetric,
  delta: LocationCategoryMetric,
) {
  existing.entries += delta.entries;
  existing.valuationCents += delta.valuationCents;
  existing.unvalued += delta.unvalued;
}

/**
 * Rolls up exact `(Location, ProductCategory)` stock cells through Location
 * ancestors (houses → rooms → bins) and into top-level ProductCategory roots
 * (plus an `Uncategorized` column when present), while precomputing each
 * root category's descendant IDs so clicking a column filters exact entries.
 */
export function rollupLocationCategoryMatrix(input: {
  locations: readonly HierarchyNodeLike[];
  categories: readonly HierarchyNodeLike[];
  cells: readonly LocationCategoryCellInput[];
}) {
  const locationById = new Map(input.locations.map((loc) => [loc.id, loc]));
  const categoryById = new Map(input.categories.map((cat) => [cat.id, cat]));

  const categoryRootOf = (id: string): string =>
    findMatrixTreeRootId(categoryById, id);

  const categorySubtreeByRoot = new Map<string, string[]>();
  for (const cat of input.categories) {
    const rootId = categoryRootOf(cat.id);
    const list = categorySubtreeByRoot.get(rootId) ?? [];
    list.push(cat.id);
    categorySubtreeByRoot.set(rootId, list);
  }

  const locationTotals = new Map<string, LocationCategoryMetric>();
  const columnTotals = new Map<string, LocationCategoryMetric>();
  const splitsByLocation = new Map<
    string,
    Map<string, LocationCategoryMetric>
  >();
  const grandTotal: LocationCategoryMetric = {
    entries: 0,
    valuationCents: 0,
    unvalued: 0,
  };

  for (const cell of input.cells) {
    if (!locationById.has(cell.locationId)) continue;
    const isLiveCat = Boolean(
      cell.productCategoryId && categoryById.has(cell.productCategoryId),
    );
    const colKey = isLiveCat
      ? categoryRootOf(cell.productCategoryId as string)
      : UNCATEGORIZED_ITEM_KEY;

    const delta: LocationCategoryMetric = {
      entries: cell.entries,
      valuationCents:
        cell.valuation != null ? Math.round(cell.valuation * 100) : 0,
      unvalued: cell.unvalued,
    };

    grandTotal.entries += delta.entries;
    grandTotal.valuationCents += delta.valuationCents;
    grandTotal.unvalued += delta.unvalued;
    addMetric(columnTotals, colKey, delta, mergeLocationCategoryMetric);
    accumulateMatrixAncestors({
      startId: cell.locationId,
      colKey,
      delta,
      hasNode: (id) => locationById.has(id),
      parentOf: (id) => locationById.get(id)?.parentId,
      rowTotals: locationTotals,
      splitsByRow: splitsByLocation,
      merge: mergeLocationCategoryMetric,
    });
  }

  let maxEntries = 0;
  let maxValuationCents = 0;
  for (const splits of splitsByLocation.values()) {
    for (const metric of splits.values()) {
      if (metric.entries > maxEntries) maxEntries = metric.entries;
      if (metric.valuationCents > maxValuationCents) {
        maxValuationCents = metric.valuationCents;
      }
    }
  }

  return {
    locationTotals,
    columnTotals,
    splitsByLocation,
    categorySubtreeByRoot,
    grandTotal,
    maxEntries,
    maxValuationCents,
  };
}
