import type {
  CatalogHomeCategory,
  CatalogRowOut,
  CatalogTableSectionOut,
} from "@cubby/schemas/catalog-table";
import {
  compileFilterCodec,
  type FilterSpecCore,
} from "@cubby/schemas/entity-definitions/list-filters";
import {
  FILTER_ANY,
  FILTER_EXACT,
  FILTER_NONE,
  FILTER_SUBTREE,
  splitExcluded,
} from "@cubby/schemas/filter-sentinel-fields";
import {
  productCategoryShortcode,
  type ProductCategoryShortcode,
} from "@cubby/schemas/identifiers";
import {
  productColorFamily,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { normalizeSizeFacetKey } from "@cubby/schemas/size";

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { toggleInSet } from "~/lib/toggle-in-set";
import type { SortState } from "~/ui/primitives/sortable-head";

export type CatalogPhotoSize = "small" | "large";

export interface CatalogTablesProps {
  readonly tables: readonly CatalogTableSectionOut[];
  readonly onOpen?: (row: CatalogRowOut) => void;
  readonly selectedRowId?: string | null;
  readonly headingAs?: "h2" | "h3" | "h4";
  readonly className?: string;
  /** Set flat on a page section's own surface instead of in panels. */
  readonly flat?: boolean;
  /** The first `rows` rows; tables past them fold to one line each. */
  readonly preview?: {
    readonly rows: number;
    readonly onOpenAll: () => void;
  };
}

/** Rows each table gets from one shared allowance; 0 folds the table. */
export function allotCatalogRows(
  tables: readonly CatalogTableSectionOut[],
  rows: number,
): readonly number[] {
  let left = rows;
  return tables.map((table, index) => {
    // A later table shows whole or not at all, so no group starts mid-list.
    if (index > 0 && table.rows.length > left) {
      left = 0;
      return 0;
    }
    const allotted = Math.min(table.rows.length, left);
    left -= allotted;
    return allotted;
  });
}

/** The entries up to the `limit`th row, without a band left empty at the end. */
export function firstCatalogRows(
  entries: readonly CatalogDisplayEntry[],
  limit: number,
): readonly CatalogDisplayEntry[] {
  let rows = 0;
  const end = entries.findIndex((entry) => {
    if (entry.kind === "group") return rows >= limit;
    rows += 1;
    return rows > limit;
  });
  const shown = end === -1 ? entries : entries.slice(0, end);
  return shown.at(-1)?.kind === "group" ? shown.slice(0, -1) : shown;
}

export type CatalogSortKey =
  | "name"
  | "brand"
  | "color"
  | "finish"
  | "size"
  | "lastPrice"
  | `spec:${string}`;

export type CatalogSortState = SortState<CatalogSortKey>;

export type CatalogFilterState = Readonly<Record<string, ReadonlySet<string>>>;

export type CatalogDisplayEntry =
  | {
      readonly kind: "group";
      readonly id: string;
      readonly title: string;
      readonly rowCount: number;
    }
  | {
      readonly kind: "row";
      readonly row: CatalogRowOut;
      /** True when this row belongs to a rendered group band (2+ matching rows, unsorted). */
      readonly inGroup: boolean;
      /** True when this row is the final member of its rendered group. */
      readonly isLastInGroup: boolean;
      /** True when this row closes a group and an ungrouped row immediately follows. */
      readonly groupEndsBeforeUngrouped: boolean;
    };

interface CatalogProcessedTable {
  readonly totalRowCount: number;
  readonly matchingRowCount: number;
  readonly entries: readonly CatalogDisplayEntry[];
}

export type CatalogHomeNode = Omit<CatalogHomeCategory, "children"> & {
  readonly children: readonly CatalogHomeNode[];
};

interface CatalogHomeSubgroup {
  readonly category: CatalogHomeNode;
  readonly tiles: readonly CatalogHomeNode[];
}

interface CatalogHomeSection {
  readonly category: CatalogHomeNode;
  readonly tiles: readonly CatalogHomeNode[];
  readonly subgroups: readonly CatalogHomeSubgroup[];
}

const SPEC_KEY_PREFIX = "spec:";

/** The color families' place among a table's filters; no spec key has a colon. */
export const COLOR_FILTER_KEY = "color:family";

/** Exact-label size filter key; keeps `US 8`, `UK 8`, and `US W 8` distinct. */
export const SIZE_FILTER_KEY = "size:exact";

const paletteOrder = new Map<ProductColorFamily, number>(
  productColorFamily.options.map((family, index) => [family, index]),
);

const mainFamily = (row: CatalogRowOut) => row.color?.families[0];

/** True when color bands would bring at least two rows together. */
export function canGroupByColor(table: CatalogTableSectionOut): boolean {
  if (!table.showColorColumn) return false;
  const families = table.rows.flatMap((row) => mainFamily(row) ?? []);
  const distinct = new Set(families).size;
  return distinct > 1 && distinct < families.length;
}

export function specSortKey(columnKey: string): CatalogSortKey {
  return `${SPEC_KEY_PREFIX}${columnKey}`;
}

export function toggleCatalogSort(
  current: CatalogSortState | null,
  column: CatalogSortKey,
): CatalogSortState | null {
  if (!current || current.key !== column) {
    return { key: column, direction: "asc" };
  }
  if (current.direction === "asc") {
    return { key: column, direction: "desc" };
  }
  return null;
}

export function toggleCatalogFilter(
  current: CatalogFilterState,
  columnKey: string,
  value: string,
): CatalogFilterState {
  const existing = current[columnKey] ?? new Set<string>();
  const nextSet = toggleInSet(existing, value);
  const next: Record<string, ReadonlySet<string>> = { ...current };
  if (nextSet.size === 0) {
    delete next[columnKey];
  } else {
    next[columnKey] = nextSet;
  }
  return next;
}

export function countActiveFilters(filters: CatalogFilterState): number {
  let count = 0;
  for (const selected of Object.values(filters)) {
    count += selected.size;
  }
  return count;
}

/**
 * Row matches when every filtered column has at least one selected value
 * matching the row's server-resolved filter option (or raw text when no
 * filter option mapping applies): OR within a column, AND across columns.
 * A color matches by any of its families.
 */
function rowMatchesFilters(
  row: CatalogRowOut,
  filters: CatalogFilterState,
): boolean {
  for (const [columnKey, selected] of Object.entries(filters)) {
    if (selected.size === 0) continue;
    if (columnKey === COLOR_FILTER_KEY) {
      if (!row.color?.families.some((family) => selected.has(family)))
        return false;
      continue;
    }
    if (columnKey === SIZE_FILTER_KEY) {
      const key = normalizeSizeFacetKey(row.specs.size?.text ?? row.size);
      if (!key) return false;
      let matched = false;
      for (const option of selected) {
        if (normalizeSizeFacetKey(option) === key) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
      continue;
    }
    const cell = row.specs[columnKey];
    const matchValue = cell?.filterOption ?? cell?.text?.trim() ?? null;
    if (!matchValue) return false;
    if (!selected.has(matchValue)) return false;
  }
  return true;
}

type SortComparable =
  | { readonly empty: true }
  | {
      readonly empty: false;
      readonly numeric: number | null;
      readonly text: string;
    };

function sortComparableForRow(
  row: CatalogRowOut,
  key: CatalogSortKey,
): SortComparable {
  if (key === "name") {
    const trimmed = row.name.trim();
    return trimmed
      ? { empty: false, numeric: null, text: trimmed }
      : { empty: true };
  }
  if (key === "brand") {
    const trimmed = row.brand?.trim() ?? "";
    return trimmed
      ? { empty: false, numeric: null, text: trimmed }
      : { empty: true };
  }
  if (key === "finish") {
    return row.finish
      ? { empty: false, numeric: null, text: row.finish }
      : { empty: true };
  }
  if (key === "color") {
    const family = mainFamily(row);
    const text = row.color?.name ?? family;
    return text
      ? {
          empty: false,
          numeric: family ? (paletteOrder.get(family) ?? null) : null,
          text,
        }
      : { empty: true };
  }
  if (key === "size") {
    const trimmed = row.size?.trim() ?? "";
    const numeric =
      typeof row.sizeSortValue === "number" &&
      Number.isFinite(row.sizeSortValue)
        ? row.sizeSortValue
        : null;
    return trimmed || numeric !== null
      ? { empty: false, numeric, text: trimmed }
      : { empty: true };
  }
  if (key === "lastPrice") {
    return typeof row.lastPrice === "number" && Number.isFinite(row.lastPrice)
      ? { empty: false, numeric: row.lastPrice, text: String(row.lastPrice) }
      : { empty: true };
  }
  const specKey = key.slice(SPEC_KEY_PREFIX.length);
  const cell = row.specs[specKey];
  const text = cell?.text?.trim() ?? "";
  if (!text) return { empty: true };
  const numeric =
    typeof cell?.sortValue === "number" && Number.isFinite(cell.sortValue)
      ? cell.sortValue
      : null;
  return {
    empty: false,
    numeric,
    text: numeric === null ? (cell?.filterOption ?? text) : text,
  };
}

/** Compare two rows under `sort`; empty values always sort last. */
function compareCatalogRows(
  a: CatalogRowOut,
  b: CatalogRowOut,
  sort: CatalogSortState,
): number {
  const left = sortComparableForRow(a, sort.key);
  const right = sortComparableForRow(b, sort.key);
  if (left.empty && right.empty) return 0;
  if (left.empty) return 1;
  if (right.empty) return -1;

  let base = 0;
  if (left.numeric !== null && right.numeric !== null) {
    base = left.numeric - right.numeric;
  } else if (left.numeric !== null) {
    base = -1;
  } else if (right.numeric !== null) {
    base = 1;
  }
  if (base === 0) {
    base = left.text.localeCompare(right.text, undefined, {
      sensitivity: "base",
      numeric: true,
    });
  }
  return sort.direction === "asc" ? base : -base;
}

/**
 * Omit the "Other" heading when a category has not been split into tables yet
 * and "Other" is the only section; keep it when other tables sit alongside it.
 */
export function shouldHideCatalogTableHeading(
  tables: readonly CatalogTableSectionOut[],
  table: CatalogTableSectionOut,
): boolean {
  return tables.length === 1 && table.id === "other";
}

/** Bands by main color family in palette order; rows without one come last. */
function colorBands(rows: readonly CatalogRowOut[]): CatalogDisplayEntry[] {
  return [...productColorFamily.options, undefined].flatMap((family) => {
    const members = rows.filter((row) => mainFamily(row) === family);
    if (!members.length) return [];
    return [
      {
        kind: "group" as const,
        id: `${COLOR_FILTER_KEY}:${family ?? "other"}`,
        title: family ?? "Other",
        rowCount: members.length,
      },
      ...members.map((row, index) => ({
        kind: "row" as const,
        row,
        inGroup: true,
        isLastInGroup: index === members.length - 1,
        groupEndsBeforeUngrouped: false,
      })),
    ];
  });
}

/** Color bands replace the version bands and keep `sort` inside each. */
export function filterAndSortCatalogTable(
  table: CatalogTableSectionOut,
  filters: CatalogFilterState,
  sort: CatalogSortState | null,
  byColor = false,
): CatalogProcessedTable {
  const filtered = table.rows.filter((row) => rowMatchesFilters(row, filters));

  if (sort) {
    const sorted = filtered.sort((a, b) => compareCatalogRows(a, b, sort));
    return {
      totalRowCount: table.rows.length,
      matchingRowCount: sorted.length,
      entries: byColor
        ? colorBands(sorted)
        : sorted.map((row) => ({
            kind: "row",
            row,
            inGroup: false,
            isLastInGroup: false,
            groupEndsBeforeUngrouped: false,
          })),
    };
  }
  if (byColor) {
    return {
      totalRowCount: table.rows.length,
      matchingRowCount: filtered.length,
      entries: colorBands(filtered),
    };
  }

  const groupCounts = new Map<string, number>();
  for (const row of filtered) {
    if (row.group) {
      groupCounts.set(row.group.id, (groupCounts.get(row.group.id) ?? 0) + 1);
    }
  }

  const resolvedGroupId = (row: CatalogRowOut | undefined): string | null => {
    const group = row?.group;
    if (!group) return null;
    return (groupCounts.get(group.id) ?? 0) >= 2 ? group.id : null;
  };

  const entries: CatalogDisplayEntry[] = [];
  let activeGroupId: string | null = null;
  for (let index = 0; index < filtered.length; index += 1) {
    const row = filtered[index]!;
    const groupId = resolvedGroupId(row);
    const inGroup = groupId !== null;
    if (groupId !== null && row.group) {
      if (activeGroupId !== groupId) {
        activeGroupId = groupId;
        entries.push({
          kind: "group",
          id: groupId,
          title: row.group.title,
          rowCount: groupCounts.get(groupId) ?? 0,
        });
      }
    } else {
      activeGroupId = null;
    }

    const nextRow = filtered[index + 1];
    const nextGroupId = resolvedGroupId(nextRow);
    const isLastInGroup = inGroup && nextGroupId !== groupId;
    const groupEndsBeforeUngrouped =
      isLastInGroup && nextRow !== undefined && nextGroupId === null;

    entries.push({
      kind: "row",
      row,
      inGroup,
      isLastInGroup,
      groupEndsBeforeUngrouped,
    });
  }

  return {
    totalRowCount: table.rows.length,
    matchingRowCount: filtered.length,
    entries,
  };
}

export function findCatalogHomeCategory(
  categories: readonly CatalogHomeNode[],
  categoryId: string,
): CatalogHomeNode | null {
  for (const category of categories) {
    if (category.id === categoryId) return category;
    const nested = findCatalogHomeCategory(category.children, categoryId);
    if (nested) return nested;
  }
  return null;
}

export function nonEmptyCatalogCategories(
  categories: readonly CatalogHomeNode[],
): CatalogHomeNode[] {
  return categories.filter((category) => category.productCount > 0);
}

/**
 * Group non-empty top-level categories into sections for Catalog home,
 * skipping empty categories at every depth.
 */
export function buildCatalogHomeSections(
  categories: readonly CatalogHomeNode[],
): {
  readonly sections: readonly CatalogHomeSection[];
  readonly standalone: readonly CatalogHomeNode[];
} {
  const sections: CatalogHomeSection[] = [];
  const standalone: CatalogHomeNode[] = [];

  for (const root of nonEmptyCatalogCategories(categories)) {
    const children = nonEmptyCatalogCategories(root.children);
    if (children.length === 0) {
      standalone.push(root);
      continue;
    }

    const tiles: CatalogHomeNode[] = [];
    const subgroups: CatalogHomeSubgroup[] = [];

    if (root.directProductCount > 0) {
      tiles.push({
        ...root,
        productCount: root.directProductCount,
        children: [],
      });
    }

    for (const child of children) {
      const grandchildren = nonEmptyCatalogCategories(child.children);
      if (grandchildren.length === 0) {
        tiles.push(child);
      } else {
        const subTiles: CatalogHomeNode[] = [];
        if (child.directProductCount > 0) {
          subTiles.push({
            ...child,
            productCount: child.directProductCount,
            children: [],
          });
        }
        subTiles.push(...grandchildren);
        subgroups.push({ category: child, tiles: subTiles });
      }
    }

    sections.push({ category: root, tiles, subgroups });
  }

  return { sections, standalone };
}

interface ProductCatalogSearchState {
  readonly singleCategoryId: ProductCategoryShortcode | null;
  readonly hasOtherFilters: boolean;
  readonly clearOtherFiltersPatch: ListSearch;
}

const CATEGORY_SENTINELS = new Set<string>([FILTER_ANY, FILTER_NONE]);

/**
 * Inspect Products list URL search params for the Catalog view:
 * resolves whether exactly one category is selected, whether any search or
 * other filter is active, and builds the patch that clears those extras.
 */
export function analyzeProductCatalogSearch(
  search: ListSearch,
  filterSpecs: readonly FilterSpecCore[],
): ProductCatalogSearchState {
  const codec = compileFilterCodec(filterSpecs);
  const decoded = codec.decode(search);
  const categoryFilter = decoded.find((filter) => filter.id === "categoryId");
  const rawCategoryValues = categoryFilter
    ? Array.isArray(categoryFilter.value)
      ? categoryFilter.value
      : [categoryFilter.value]
    : [];

  const { included, excluded } = splitExcluded(
    rawCategoryValues.filter(
      (value) => value !== FILTER_EXACT && value !== FILTER_SUBTREE,
    ),
  );
  const hasCategorySentinel = included.some((value) =>
    CATEGORY_SENTINELS.has(value),
  );
  const validCategories = included.flatMap((value) => {
    const parsed = productCategoryShortcode.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });

  const singleCategoryId =
    validCategories.length === 1 &&
    excluded.length === 0 &&
    !hasCategorySentinel
      ? (validCategories[0] ?? null)
      : null;

  const hasSearchQuery =
    typeof search.searchQuery === "string" &&
    search.searchQuery.trim().length > 0;
  const hasNonCategoryFilter = decoded.some(
    (filter) => filter.id !== "categoryId",
  );
  const unsupportedCategories =
    validCategories.length > 1 || excluded.length > 0 || hasCategorySentinel;
  const hasOtherFilters =
    hasSearchQuery || hasNonCategoryFilter || unsupportedCategories;

  const clearOtherFiltersPatch: Record<string, string | undefined> = {
    searchQuery: undefined,
  };
  for (const key of codec.keys) {
    if (key === "category") {
      if (singleCategoryId !== null) {
        clearOtherFiltersPatch[key] = singleCategoryId;
      } else if (unsupportedCategories) {
        clearOtherFiltersPatch[key] = undefined;
      }
      continue;
    }
    if (key in search && search[key] !== undefined) {
      clearOtherFiltersPatch[key] = undefined;
    }
  }
  clearOtherFiltersPatch.view = "catalog";

  return {
    singleCategoryId,
    hasOtherFilters,
    clearOtherFiltersPatch,
  };
}
