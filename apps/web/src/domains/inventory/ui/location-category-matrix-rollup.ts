export const UNCATEGORIZED_ITEM_KEY = "__uncategorized__";

export interface LocationCategoryMetric {
  entries: number;
  valuationCents: number;
  unvalued: number;
}

export interface HierarchyNodeLike {
  id: string;
  parentId?: string | null;
}

export interface LocationCategoryCellInput {
  locationId: string;
  productCategoryId: string | null;
  entries: number;
  valuation: number | null;
  unvalued: number;
}

function addMetric(
  target: Map<string, LocationCategoryMetric>,
  key: string,
  delta: LocationCategoryMetric,
) {
  const existing = target.get(key);
  if (existing) {
    existing.entries += delta.entries;
    existing.valuationCents += delta.valuationCents;
    existing.unvalued += delta.unvalued;
  } else {
    target.set(key, { ...delta });
  }
}

function addNestedMetric(
  outer: Map<string, Map<string, LocationCategoryMetric>>,
  outerKey: string,
  innerKey: string,
  delta: LocationCategoryMetric,
) {
  let inner = outer.get(outerKey);
  if (!inner) {
    inner = new Map();
    outer.set(outerKey, inner);
  }
  addMetric(inner, innerKey, delta);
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

  const categoryRootOf = (id: string): string => {
    const seen = new Set<string>();
    let cursor = id;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const parentId = categoryById.get(cursor)?.parentId;
      if (!parentId || !categoryById.has(parentId)) return cursor;
      cursor = parentId;
    }
    return id;
  };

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
    addMetric(columnTotals, colKey, delta);

    const seen = new Set<string>();
    let cursor: string | null | undefined = cell.locationId;
    while (cursor && locationById.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      addMetric(locationTotals, cursor, delta);
      addNestedMetric(splitsByLocation, cursor, colKey, delta);
      cursor = locationById.get(cursor)?.parentId;
    }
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
