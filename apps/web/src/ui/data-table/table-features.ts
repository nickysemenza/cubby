import {
  type CellContext,
  type CellData,
  type Column,
  type ColumnDef,
  columnFilteringFeature,
  columnOrderingFeature,
  columnPinningFeature,
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  createExpandedRowModel,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  createTableHook,
  type FilterFn,
  filterFn_arrIncludes,
  filterFn_arrIncludesSome,
  filterFn_equals,
  filterFn_inDateRange,
  filterFn_includesString,
  filterFn_inNumberRange,
  filterFn_weakEquals,
  metaHelper,
  type ReactTable,
  type Row,
  type RowData,
  rowExpandingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  sortFn_datetime,
  sortFn_text,
  type TableState,
  tableFeatures,
} from "@tanstack/react-table";
import { useMemo } from "react";

import type { CubbyColumnMeta, CubbyTableMeta } from "./table-meta";

/**
 * The shared feature surface for every Cubby table.
 *
 * A single superset keeps table chrome and column factories interoperable while
 * still excluding features Cubby does not use (grouping, aggregation, global
 * filtering, row pinning, faceting, and native cell spanning). Grouping and
 * totals are server-ordered (`GroupConfig`, `meta.serverTotals`); facet counts
 * come from the server too, because a client facet would count only the
 * loaded page and read as the full set.
 *
 * v9 resolves `filterFn: "auto"` / `sortFn: "auto"` only against these
 * registries — an unregistered name skips the filter (every row passes) and
 * sorts with `basic`. Keys are TanStack's conventional auto names.
 */
export const cubbyTableFeatures = tableFeatures({
  columnFilteringFeature,
  columnOrderingFeature,
  columnPinningFeature,
  columnSizingFeature,
  columnResizingFeature,
  columnVisibilityFeature,
  rowSortingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowExpandingFeature,
  filterFns: {
    includesString: filterFn_includesString,
    inNumberRange: filterFn_inNumberRange,
    inDateRange: filterFn_inDateRange,
    equals: filterFn_equals,
    weakEquals: filterFn_weakEquals,
    arrIncludes: filterFn_arrIncludes,
    arrIncludesSome: filterFn_arrIncludesSome,
  },
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    text: sortFn_text,
    datetime: sortFn_datetime,
    basic: sortFn_basic,
  },
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  expandedRowModel: createExpandedRowModel(),
  columnMeta: metaHelper<CubbyColumnMeta>(),
  tableMeta: metaHelper<CubbyTableMeta>(),
});

const cubbyTableHook = createTableHook({
  features: cubbyTableFeatures,
  columnResizeMode: "onEnd",
});

/**
 * In-memory tables that never mention pagination render every row. TanStack's
 * paginated row model otherwise defaults to 10 per page, silently paging
 * tables that set no pagination at all.
 */
const UNPAGED = { pageIndex: 0, pageSize: Number.MAX_SAFE_INTEGER } as const;

type PaginationOptions = {
  manualPagination?: boolean;
  rowCount?: number;
  pageCount?: number;
  initialState?: { pagination?: unknown };
  state?: { pagination?: unknown };
};

function withUnpagedDefault<TOptions extends PaginationOptions>(
  options: TOptions,
): TOptions {
  // A row or page count is a server's paging; it keeps TanStack's pages.
  if (
    options.manualPagination ||
    options.rowCount !== undefined ||
    options.pageCount !== undefined ||
    options.state?.pagination !== undefined ||
    options.initialState?.pagination !== undefined
  )
    return options;
  return {
    ...options,
    initialState: { ...options.initialState, pagination: UNPAGED },
  };
}

/** An unpaged table has no pages to step through, so it shows no pager. */
export function isUnpaged(pageSize: number): boolean {
  return pageSize === UNPAGED.pageSize;
}

type StructuralTableState = ReturnType<
  typeof cubbyStructuralTableStateSelector
>;

type AppTableOptions<TData extends RowData> = Parameters<
  typeof cubbyTableHook.useAppTable<TData>
>[0];
type AppTable<TData extends RowData, TSelected> = ReturnType<
  typeof cubbyTableHook.useAppTable<TData, TSelected>
>;

/** Selection and live resize deltas have their own subscriptions in the grid. */
export function useCubbyTable<TData extends RowData>(
  options: AppTableOptions<TData>,
  selector?: undefined,
): AppTable<TData, StructuralTableState>;
export function useCubbyTable<TData extends RowData, TSelected>(
  options: AppTableOptions<TData>,
  selector: (state: TableState<CubbyTableFeatures>) => TSelected,
): AppTable<TData, TSelected>;
export function useCubbyTable<TData extends RowData, TSelected>(
  options: AppTableOptions<TData>,
  selector?: (state: TableState<CubbyTableFeatures>) => TSelected,
) {
  const tableOptions = useMemo(() => withUnpagedDefault(options), [options]);
  return cubbyTableHook.useAppTable<TData, TSelected | StructuralTableState>(
    tableOptions,
    selector ?? cubbyStructuralTableStateSelector,
  );
}

/**
 * The table owner renders row and column layout. Selection controls and resize
 * handles subscribe to their own atoms so they can update independently.
 */
function cubbyStructuralTableStateSelector(
  state: TableState<CubbyTableFeatures>,
) {
  return {
    sorting: state.sorting,
    columnFilters: state.columnFilters,
    pagination: state.pagination,
    expanded: state.expanded,
    columnOrder: state.columnOrder,
    columnPinning: state.columnPinning,
    columnVisibility: state.columnVisibility,
    columnSizing: state.columnSizing,
  };
}

type CubbyTableFeatures = typeof cubbyTableFeatures;
export type CubbyTable<TData extends RowData> = ReactTable<
  CubbyTableFeatures,
  TData,
  StructuralTableState
>;
export type CubbyRow<TData extends RowData> = Row<CubbyTableFeatures, TData>;
export type CubbyColumn<
  TData extends RowData,
  TValue extends CellData = CellData,
> = Column<CubbyTableFeatures, TData, TValue>;
export type CubbyColumnDef<
  TData extends RowData,
  TValue extends CellData = CellData,
> = ColumnDef<CubbyTableFeatures, TData, TValue>;
export type CubbyColumnHelper<TData extends RowData> = ReturnType<
  typeof cubbyTableHook.createAppColumnHelper<TData>
>;
export type CubbyCellContext<
  TData extends RowData,
  TValue extends CellData = CellData,
> = CellContext<CubbyTableFeatures, TData, TValue>;
export type CubbyFilterFn<TData extends RowData> = FilterFn<
  CubbyTableFeatures,
  TData
>;

export function createCubbyColumnHelper<
  TData extends RowData,
>(): CubbyColumnHelper<TData> {
  return cubbyTableHook.createAppColumnHelper<TData>();
}

/** A visitor preserves one column's captured accessor value type. */
interface CubbyColumnEntry<TData extends RowData> {
  visit<TResult>(
    visitor: <TValue extends CellData>(
      definition: CubbyColumnDef<TData, TValue>,
    ) => TResult,
  ): TResult;
}

class CapturedCubbyColumn<
  TData extends RowData,
  TValue extends CellData,
> implements CubbyColumnEntry<TData> {
  constructor(private readonly definition: CubbyColumnDef<TData, TValue>) {}

  visit<TResult>(
    visitor: <TValueForVisitor extends CellData>(
      definition: CubbyColumnDef<TData, TValueForVisitor>,
    ) => TResult,
  ): TResult {
    return visitor(this.definition);
  }
}

/**
 * Heterogeneous column collection. Each `add` call captures its own `TValue`;
 * consumers can inspect definitions only through a generic visitor instead of
 * widening every accessor to an uncorrelated array element type.
 */
export interface CubbyColumnCollection<TData extends RowData> {
  readonly length: number;
  visit<TResult>(
    visitor: <TValue extends CellData>(
      definition: CubbyColumnDef<TData, TValue>,
    ) => TResult,
  ): TResult[];
  filter(
    predicate: <TValue extends CellData>(
      definition: CubbyColumnDef<TData, TValue>,
    ) => boolean,
  ): CubbyColumnCollection<TData>;
}

export function createCubbyColumnCollection<TData extends RowData>(
  build: (
    add: <TValue extends CellData>(
      definition: CubbyColumnDef<TData, TValue>,
    ) => void,
  ) => void,
): CubbyColumnCollection<TData> {
  const entries: CubbyColumnEntry<TData>[] = [];
  build((definition) => {
    entries.push(new CapturedCubbyColumn(definition));
  });
  return {
    length: entries.length,
    visit: (visitor) => entries.map((entry) => entry.visit(visitor)),
    filter: (predicate) =>
      createCubbyColumnCollection<TData>((add) => {
        for (const entry of entries) {
          entry.visit((definition) => {
            if (predicate(definition)) add(definition);
          });
        }
      }),
  };
}

/**
 * The sole TanStack interop boundary for heterogeneous definitions.
 *
 * SAFETY: a collection only admits a `CubbyColumnDef<TData, TValue>` through
 * its generic collector. TanStack stores every definition with that captured
 * TValue but represents the outer list as one array, an existential type that
 * TypeScript cannot express. No caller may inspect TValue after this point.
 */
export function materializeCubbyColumns<TData extends RowData>(
  columns: CubbyColumnCollection<TData>,
): ColumnDef<CubbyTableFeatures, TData, CellData>[] {
  return columns.visit(
    (definition) =>
      // SAFETY: the generic collector captured this definition's TValue; TanStack
      // consumes the outer array opaquely and never exposes a cross-column TValue.
      definition as ColumnDef<CubbyTableFeatures, TData, CellData>,
  );
}
