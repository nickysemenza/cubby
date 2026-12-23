import type {
  CatalogHomeCategory,
  CatalogRowOut,
  CatalogTableSectionOut,
} from "@cubby/schemas/catalog-table";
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

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { compileFilterCodec, type FilterSpecCore } from "~/entity/filters";
import { toggleInSet } from "~/lib/toggle-in-set";
import type { SortState } from "~/ui/primitives/sortable-head";

export type CatalogPhotoSize = "small" | "large";

export interface CatalogTablesProps {
  readonly tables: readonly CatalogTableSectionOut[];
  readonly onOpen?: (row: CatalogRowOut) => void;
  readonly selectedRowId?: string | null;
  readonly headingAs?: "h2" | "h3" | "h4";
  readonly photoSizeStorageKey?: string;
  readonly className?: string;
}

export type CatalogSortKey =
  | "name"
  | "brand"
  | "size"
  | "lastPrice"
  | `spec:${string}`;

export type CatalogSortState = SortState<CatalogSortKey>;

export type CatalogFilterState = Readonly<Record<string, ReadonlySet<string>>>;

interface CatalogFilterColumn {
  readonly key: string;
  readonly label: string;
  readonly options: readonly string[];
  /** Each cell text to the option that stands for it. */
  readonly optionOf: ReadonlyMap<string, string>;
}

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

interface ResolvedCatalogColumns {
  readonly showSizeColumn: boolean;
  readonly specColumns: CatalogTableSectionOut["specColumns"];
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

interface NormalizedSpecCell {
  readonly text: string | null;
  readonly sortValue: number | null;
}

const SPEC_KEY_PREFIX = "spec:";
const MIN_FILTER_TABLE_ROWS = 8;
const MIN_FILTER_VALUES = 2;
const MAX_FILTER_VALUES = 12;

export function specSortKey(columnKey: string): CatalogSortKey {
  return `${SPEC_KEY_PREFIX}${columnKey}`;
}

/** Letter sizes in wearing order, below every measured value. */
const LETTER_SIZE_ORDER = new Map(
  [
    ["xxs", "2xs"],
    ["xs", "x-small", "extra small"],
    ["s", "sm", "small"],
    ["m", "med", "medium"],
    ["l", "lg", "large"],
    ["xl", "x-large", "extra large"],
    ["xxl", "2xl", "xx-large"],
    ["xxxl", "3xl"],
  ].flatMap((names, index, sizes) =>
    names.map((name) => [name, index - sizes.length] as const),
  ),
);

export function normalizeSpecCell(
  cell: CatalogRowOut["specs"][string] | undefined,
): NormalizedSpecCell {
  if (cell == null) return { text: null, sortValue: null };
  const trimmed = cell.text?.trim() ?? "";
  const sortValue =
    typeof cell.sortValue === "number" && Number.isFinite(cell.sortValue)
      ? cell.sortValue
      : (LETTER_SIZE_ORDER.get(trimmed.toLowerCase()) ?? null);
  return {
    text: trimmed.length > 0 ? trimmed : null,
    sortValue: trimmed.length > 0 ? sortValue : null,
  };
}

function normalizeForSizeMatch(value: string | null | undefined): string {
  return value?.trim().replace(/\s+/gu, " ").toLowerCase() ?? "";
}

/**
 * Never show both Size and a column whose non-empty cells all repeat Size.
 * When a column repeats Size on every row that carries a Size, keep that
 * column's specific heading and hide generic Size; otherwise drop the
 * repeating column so partial Size values are never lost. A table's own `size`
 * column already falls back to the Product's size, so it replaces the generic one.
 */
export function resolveCatalogColumns(
  table: CatalogTableSectionOut,
): ResolvedCatalogColumns {
  const ownSize = table.specColumns.some(({ key }) => key === "size");
  if (ownSize || !table.rows.some((row) => normalizeForSizeMatch(row.size))) {
    return { showSizeColumn: false, specColumns: table.specColumns };
  }
  let showSizeColumn = true;
  const specColumns: CatalogTableSectionOut["specColumns"] = [];

  for (const column of table.specColumns) {
    let filledSpecCount = 0;
    let allSpecCellsRepeatSize = true;
    let coversEveryRowWithSize = true;

    for (const row of table.rows) {
      const sizeText = normalizeForSizeMatch(row.size);
      const specText = normalizeForSizeMatch(
        normalizeSpecCell(row.specs[column.key]).text,
      );
      if (specText.length > 0) {
        filledSpecCount += 1;
        if (sizeText.length === 0 || specText !== sizeText) {
          allSpecCellsRepeatSize = false;
        }
      }
      if (sizeText.length > 0 && specText !== sizeText) {
        coversEveryRowWithSize = false;
      }
    }

    if (filledSpecCount > 0 && allSpecCellsRepeatSize) {
      if (coversEveryRowWithSize && showSizeColumn) {
        showSizeColumn = false;
        specColumns.push(column);
      }
      continue;
    }

    specColumns.push(column);
  }

  return { showSizeColumn, specColumns };
}

/**
 * Collect filter chip columns for visible columns that have 2 to 12 distinct
 * values, only when the table has at least 8 rows. Texts for one value ("M" and
 * "MEDIUM", "5" and "5-Pack") share one chip, labelled with the commonest text.
 */
export function collectSpecFilterColumns(
  table: CatalogTableSectionOut,
  specColumns: CatalogTableSectionOut["specColumns"] = resolveCatalogColumns(
    table,
  ).specColumns,
): CatalogFilterColumn[] {
  if (table.rows.length < MIN_FILTER_TABLE_ROWS) return [];

  const columns: CatalogFilterColumn[] = [];
  for (const column of specColumns) {
    const values = new Map<
      string,
      { sortValue: number | null; texts: Map<string, number> }
    >();
    for (const row of table.rows) {
      const { text, sortValue } = normalizeSpecCell(row.specs[column.key]);
      if (text == null) continue;
      const key =
        sortValue === null
          ? normalizeForSizeMatch(text)
          : `= ${Math.round(sortValue * 10_000)}`;
      const value = values.get(key) ?? { sortValue, texts: new Map() };
      value.texts.set(text, (value.texts.get(text) ?? 0) + 1);
      values.set(key, value);
    }
    if (values.size < MIN_FILTER_VALUES || values.size > MAX_FILTER_VALUES) {
      continue;
    }
    const optionOf = new Map<string, string>();
    const options = [...values.values()]
      .map(({ sortValue, texts }) => {
        const [option] = [...texts].reduce((best, next) =>
          next[1] > best[1] ? next : best,
        );
        for (const text of texts.keys()) optionOf.set(text, option);
        return [option, sortValue] as const;
      })
      .sort(([textA, numA], [textB, numB]) => {
        if (numA !== null && numB !== null && numA !== numB) {
          return numA - numB;
        }
        if (numA !== null && numB === null) return -1;
        if (numA === null && numB !== null) return 1;
        return textA.localeCompare(textB, undefined, {
          sensitivity: "base",
          numeric: true,
        });
      })
      .map(([text]) => text);
    columns.push({ key: column.key, label: column.label, options, optionOf });
  }

  return columns;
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
 * matching the row's cell (OR within a column, AND across columns).
 */
function rowMatchesFilters(
  row: CatalogRowOut,
  filters: CatalogFilterState,
  optionOf: ReadonlyMap<string, ReadonlyMap<string, string>>,
): boolean {
  for (const [columnKey, selected] of Object.entries(filters)) {
    if (selected.size === 0) continue;
    const { text } = normalizeSpecCell(row.specs[columnKey]);
    if (text === null) return false;
    if (!selected.has(optionOf.get(columnKey)?.get(text) ?? text)) return false;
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
  const { text, sortValue } = normalizeSpecCell(row.specs[specKey]);
  return text === null
    ? { empty: true }
    : { empty: false, numeric: sortValue, text };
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

  let base: number;
  if (left.numeric !== null && right.numeric !== null) {
    base = left.numeric - right.numeric;
  } else if (left.numeric !== null) {
    base = -1;
  } else if (right.numeric !== null) {
    base = 1;
  } else {
    base = left.text.localeCompare(right.text, undefined, {
      sensitivity: "base",
      numeric: true,
    });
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

export function filterAndSortCatalogTable(
  table: CatalogTableSectionOut,
  filters: CatalogFilterState,
  sort: CatalogSortState | null,
): CatalogProcessedTable {
  const optionOf = new Map(
    collectSpecFilterColumns(table).map((column) => [
      column.key,
      column.optionOf,
    ]),
  );
  const filtered = table.rows.filter((row) =>
    rowMatchesFilters(row, filters, optionOf),
  );

  if (sort) {
    const sorted =
      filtered.length <= 1
        ? filtered
        : [...filtered].sort((a, b) => compareCatalogRows(a, b, sort));
    return {
      totalRowCount: table.rows.length,
      matchingRowCount: sorted.length,
      entries: sorted.map((row) => ({
        kind: "row",
        row,
        inGroup: false,
        isLastInGroup: false,
        groupEndsBeforeUngrouped: false,
      })),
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

const CATEGORY_SENTINELS = new Set<string>([
  FILTER_ANY,
  FILTER_NONE,
  FILTER_EXACT,
  FILTER_SUBTREE,
]);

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
  const hasOtherFilters =
    hasSearchQuery ||
    hasNonCategoryFilter ||
    excluded.length > 0 ||
    hasCategorySentinel;

  const clearOtherFiltersPatch: Record<string, string | undefined> = {
    searchQuery: undefined,
  };
  for (const key of codec.keys) {
    if (key === "category") {
      if (singleCategoryId !== null) {
        clearOtherFiltersPatch[key] = singleCategoryId;
      } else if (hasCategorySentinel) {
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
