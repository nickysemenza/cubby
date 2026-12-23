import { toggleInSet } from "~/lib/toggle-in-set";
import type { SortState } from "~/ui/primitives/sortable-head";

export type CatalogPhotoSize = "small" | "large";

interface CatalogSpecColumn {
  readonly key: string;
  readonly label: string;
  readonly align?: "start" | "end";
}

interface CatalogSpecCellObject {
  readonly text: string | null;
  readonly sortValue?: number | null;
}

/** A spec cell: plain display text, null when unknown, or an object with a numeric sort value. */
type CatalogSpecCell = string | null | CatalogSpecCellObject;

export interface CatalogRow {
  /** Product shortcode passed to `<EntityRefLink entity="product" />`. */
  readonly id: string;
  readonly name: string;
  readonly brand?: string | null;
  readonly size?: string | null;
  readonly sizeSortValue?: number | null;
  /** Last paid price in USD dollars, or `null` when unknown. */
  readonly lastPrice?: number | null;
  readonly photoUrl?: string | null;
  readonly photoAlt?: string;
  readonly specs?: Readonly<Record<string, CatalogSpecCell | undefined>>;
}

interface CatalogRowGroup {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string | null;
  readonly photoUrl?: string | null;
  readonly photoAlt?: string;
  /** Show one photo on this sub-heading instead of repeating a photo per row. */
  readonly sharedPhoto?: boolean;
  readonly rows: readonly CatalogRow[];
}

export interface CatalogTableSection {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly specColumns: readonly CatalogSpecColumn[];
  /** Show one photo per group sub-heading across every group in this table. */
  readonly sharedPhoto?: boolean;
  readonly rows?: readonly CatalogRow[];
  readonly groups?: readonly CatalogRowGroup[];
}

export interface CatalogTablesProps {
  readonly tables: readonly CatalogTableSection[];
  readonly onOpen?: (row: CatalogRow) => void;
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
}

interface CatalogProcessedGroup {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string | null;
  readonly sharedPhoto: boolean;
  readonly photoUrl: string | null;
  readonly photoAlt: string;
  readonly rows: readonly CatalogRow[];
}

interface CatalogProcessedTable {
  readonly totalRowCount: number;
  readonly matchingRowCount: number;
  readonly showRowPhotoColumn: boolean;
  readonly grouped: boolean;
  readonly rows: readonly CatalogRow[];
  readonly groups: readonly CatalogProcessedGroup[];
}

interface NormalizedSpecCell {
  readonly text: string | null;
  readonly sortValue: number | null;
}

const SPEC_KEY_PREFIX = "spec:";

export function specSortKey(columnKey: string): CatalogSortKey {
  return `${SPEC_KEY_PREFIX}${columnKey}`;
}

export function normalizeSpecCell(
  cell: CatalogSpecCell | undefined,
): NormalizedSpecCell {
  if (cell == null) return { text: null, sortValue: null };
  if (typeof cell === "string") {
    const trimmed = cell.trim();
    return { text: trimmed.length > 0 ? trimmed : null, sortValue: null };
  }
  const trimmed = cell.text?.trim() ?? "";
  const sortValue =
    typeof cell.sortValue === "number" && Number.isFinite(cell.sortValue)
      ? cell.sortValue
      : null;
  return {
    text: trimmed.length > 0 ? trimmed : null,
    sortValue: trimmed.length > 0 ? sortValue : null,
  };
}

function allTableRows(table: CatalogTableSection): readonly CatalogRow[] {
  if (table.groups) return table.groups.flatMap((group) => group.rows);
  return table.rows ?? [];
}

/** Collect distinct non-null values for each spec column, ordered by sortValue then text. */
export function collectSpecFilterColumns(
  table: CatalogTableSection,
): CatalogFilterColumn[] {
  const rows = allTableRows(table);
  const columns: CatalogFilterColumn[] = [];

  for (const column of table.specColumns) {
    const values = new Map<string, number | null>();
    for (const row of rows) {
      const { text, sortValue } = normalizeSpecCell(row.specs?.[column.key]);
      if (text == null) continue;
      const existing = values.get(text);
      if (existing === undefined) {
        values.set(text, sortValue);
      } else if (
        sortValue !== null &&
        (existing === null || sortValue < existing)
      ) {
        values.set(text, sortValue);
      }
    }
    if (values.size === 0) continue;
    const options = [...values.entries()]
      .sort(([textA, numA], [textB, numB]) => {
        if (numA !== null && numB !== null && numA !== numB) {
          return numA - numB;
        }
        if (numA !== null && numB === null) return -1;
        if (numA === null && numB !== null) return 1;
        return textA.localeCompare(textB, undefined, { sensitivity: "base" });
      })
      .map(([text]) => text);
    columns.push({ key: column.key, label: column.label, options });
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
  row: CatalogRow,
  filters: CatalogFilterState,
): boolean {
  for (const [columnKey, selected] of Object.entries(filters)) {
    if (selected.size === 0) continue;
    const { text } = normalizeSpecCell(row.specs?.[columnKey]);
    if (text === null || !selected.has(text)) return false;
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
  row: CatalogRow,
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
  const { text, sortValue } = normalizeSpecCell(row.specs?.[specKey]);
  return text === null
    ? { empty: true }
    : { empty: false, numeric: sortValue, text };
}

/** Compare two rows under `sort`; empty values always sort last. */
function compareCatalogRows(
  a: CatalogRow,
  b: CatalogRow,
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
    });
  }
  if (base === 0) {
    base = left.text.localeCompare(right.text, undefined, {
      sensitivity: "base",
    });
  }
  return sort.direction === "asc" ? base : -base;
}

function sortRows(
  rows: readonly CatalogRow[],
  sort: CatalogSortState | null,
): readonly CatalogRow[] {
  if (!sort || rows.length <= 1) return rows;
  return [...rows].sort((a, b) => compareCatalogRows(a, b, sort));
}

export function filterAndSortCatalogTable(
  table: CatalogTableSection,
  filters: CatalogFilterState,
  sort: CatalogSortState | null,
): CatalogProcessedTable {
  if (table.groups) {
    let totalRowCount = 0;
    let matchingRowCount = 0;
    let showRowPhotoColumn = false;
    const processedGroups: CatalogProcessedGroup[] = [];

    for (const group of table.groups) {
      totalRowCount += group.rows.length;
      const sharedPhoto = group.sharedPhoto ?? table.sharedPhoto ?? false;
      if (!sharedPhoto) showRowPhotoColumn = true;

      const filtered = group.rows.filter((row) =>
        rowMatchesFilters(row, filters),
      );
      if (filtered.length === 0) continue;

      const sorted = sortRows(filtered, sort);
      matchingRowCount += sorted.length;

      const fallbackPhoto =
        group.photoUrl ??
        group.rows.find((row) => Boolean(row.photoUrl))?.photoUrl ??
        null;

      processedGroups.push({
        id: group.id,
        label: group.label,
        subtitle: group.subtitle ?? null,
        sharedPhoto,
        photoUrl: sharedPhoto ? fallbackPhoto : null,
        photoAlt: group.photoAlt ?? group.label,
        rows: sorted,
      });
    }

    return {
      totalRowCount,
      matchingRowCount,
      showRowPhotoColumn,
      grouped: true,
      rows: [],
      groups: processedGroups,
    };
  }

  const sourceRows = table.rows ?? [];
  const filtered = sourceRows.filter((row) => rowMatchesFilters(row, filters));
  const sorted = sortRows(filtered, sort);

  return {
    totalRowCount: sourceRows.length,
    matchingRowCount: sorted.length,
    showRowPhotoColumn: true,
    grouped: false,
    rows: sorted,
    groups: [],
  };
}
