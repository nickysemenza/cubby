import {
  type CellData,
  type ColumnFiltersState,
  type ColumnOrderState,
  type ColumnPinningPosition,
  type ColumnPinningState,
  type ColumnSizingState,
  type ColumnVisibilityState,
  type columnResizingState,
  constructRow,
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
  type ExpandedState,
  filterFn_arrIncludes,
  filterFn_arrIncludesSome,
  filterFn_equals,
  filterFn_inDateRange,
  filterFn_includesString,
  filterFn_inNumberRange,
  filterFn_weakEquals,
  metaHelper,
  type OnChangeFn,
  type PaginationState,
  type RowData,
  rowExpandingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  type RowSelectionState,
  rowSortingFeature,
  type SortDirection,
  sortFn_alphanumeric,
  sortFn_basic,
  sortFn_datetime,
  sortFn_text,
  type SortingState,
  type SubscribeSource,
  tableFeatures,
  type Updater,
} from "@tanstack/react-table";
import { type ReactNode, useMemo } from "react";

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
const cubbyTableFeatures = tableFeatures({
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
  return pageSize >= UNPAGED.pageSize;
}

/*
 * The table surface Cubby uses, as flat interfaces.
 *
 * TanStack derives each of these by intersecting a conditional map over every
 * registered feature, and instantiates that map again for each row type. These
 * name the members Cubby calls once instead. Add a member here when a caller
 * needs it; `useCubbyTable`, `createCubbyColumnHelper` and
 * `constructCubbyRow` are the only places the two vocabularies meet.
 */

interface CubbyTableState {
  sorting: SortingState;
  columnFilters: ColumnFiltersState;
  pagination: PaginationState;
  expanded: ExpandedState;
  rowSelection: RowSelectionState;
  columnOrder: ColumnOrderState;
  columnPinning: ColumnPinningState;
  columnVisibility: ColumnVisibilityState;
  columnSizing: ColumnSizingState;
  columnResizing: columnResizingState;
}

type StructuralTableState = ReturnType<
  typeof cubbyStructuralTableStateSelector
>;

interface CubbyTableOptions<in out TData extends RowData> {
  data: readonly TData[];
  columns: readonly CubbyColumnDef<TData>[];
  meta?: CubbyTableMeta;
  initialState?: Partial<CubbyTableState>;
  state?: Partial<CubbyTableState>;
  getRowId?: (row: TData, index: number) => string;
  getSubRows?: (row: TData, index: number) => readonly TData[] | undefined;

  enableSorting?: boolean;
  enableMultiSort?: boolean;
  enableSortingRemoval?: boolean;
  maxMultiSortColCount?: number;
  sortDescFirst?: boolean;
  manualSorting?: boolean;
  onSortingChange?: OnChangeFn<SortingState>;

  enableFilters?: boolean;
  manualFiltering?: boolean;
  filterFromLeafRows?: boolean;
  onColumnFiltersChange?: OnChangeFn<ColumnFiltersState>;

  manualPagination?: boolean;
  rowCount?: number;
  onPaginationChange?: OnChangeFn<PaginationState>;

  enableRowSelection?: boolean | ((row: CubbyRow<TData>) => boolean);
  enableRowRangeSelection?: boolean;
  onRowSelectionChange?: OnChangeFn<RowSelectionState>;

  getRowCanExpand?: (row: CubbyRow<TData>) => boolean;
  paginateExpandedRows?: boolean;
  autoResetExpanded?: boolean;
  onExpandedChange?: OnChangeFn<ExpandedState>;

  onColumnVisibilityChange?: OnChangeFn<ColumnVisibilityState>;
}

interface CubbyRowModel<in out TData extends RowData> {
  rows: CubbyRow<TData>[];
  flatRows: CubbyRow<TData>[];
}

interface CubbySubscribe {
  <TSource>(props: {
    source: SubscribeSource<TSource>;
    selector?: undefined;
    children: (state: TSource) => ReactNode;
  }): ReactNode;
  <TSource, TSelected>(props: {
    source: SubscribeSource<TSource>;
    selector: (state: TSource) => TSelected;
    children: (state: TSelected) => ReactNode;
  }): ReactNode;
}

/** The core instance a row or a cell context points back to. */
interface CubbyTableCore<in out TData extends RowData> {
  readonly options: Readonly<CubbyTableOptions<TData>>;
  /** Live per-slice state, for the subscriptions the owner does not render. */
  readonly atoms: {
    readonly [K in keyof CubbyTableState]: SubscribeSource<CubbyTableState[K]>;
  };

  getCoreRowModel: () => CubbyRowModel<TData>;
  getFilteredRowModel: () => CubbyRowModel<TData>;
  getPrePaginatedRowModel: () => CubbyRowModel<TData>;
  getRowModel: () => CubbyRowModel<TData>;
  getSelectedRowModel: () => CubbyRowModel<TData>;
  getFilteredSelectedRowModel: () => CubbyRowModel<TData>;
  getRow: (id: string) => CubbyRow<TData>;

  getColumn: (columnId: string) => CubbyColumn<TData> | undefined;
  getAllLeafColumns: () => CubbyColumn<TData>[];
  getStartLeafColumns: () => CubbyColumn<TData>[];
  getCenterLeafColumns: () => CubbyColumn<TData>[];
  getEndLeafColumns: () => CubbyColumn<TData>[];
  getVisibleLeafColumns: () => CubbyColumn<TData>[];
  getStartVisibleLeafColumns: () => CubbyColumn<TData>[];
  getCenterVisibleLeafColumns: () => CubbyColumn<TData>[];
  getEndVisibleLeafColumns: () => CubbyColumn<TData>[];

  getHeaderGroups: () => CubbyHeaderGroup<TData>[];
  getStartHeaderGroups: () => CubbyHeaderGroup<TData>[];
  getCenterHeaderGroups: () => CubbyHeaderGroup<TData>[];
  getEndHeaderGroups: () => CubbyHeaderGroup<TData>[];
  getStartFooterGroups: () => CubbyHeaderGroup<TData>[];
  getCenterFooterGroups: () => CubbyHeaderGroup<TData>[];
  getEndFooterGroups: () => CubbyHeaderGroup<TData>[];

  setSorting: (updater: Updater<SortingState>) => void;
  setColumnFilters: (updater: Updater<ColumnFiltersState>) => void;
  resetColumnFilters: (defaultState?: boolean) => void;
  setColumnOrder: (updater: Updater<ColumnOrderState>) => void;
  setColumnPinning: (updater: Updater<ColumnPinningState>) => void;
  setColumnSizing: (updater: Updater<ColumnSizingState>) => void;
  setColumnVisibility: (updater: Updater<ColumnVisibilityState>) => void;
  resetColumnVisibility: (defaultState?: boolean) => void;

  getPageCount: () => number;
  getRowCount: () => number;
  getCanNextPage: () => boolean;
  getCanPreviousPage: () => boolean;
  nextPage: () => void;
  previousPage: () => void;
  setPageIndex: (updater: Updater<number>) => void;
  setPageSize: (updater: Updater<number>) => void;

  setExpanded: (updater: Updater<ExpandedState>) => void;
  setRowSelection: (updater: Updater<RowSelectionState>) => void;
  resetRowSelection: (defaultState?: boolean) => void;
  getIsAllPageRowsSelected: () => boolean;
  getIsSomePageRowsSelected: () => boolean;
  toggleAllPageRowsSelected: (value?: boolean) => void;

  getIsAllRowsExpanded: () => boolean;
  toggleAllRowsExpanded: (expanded?: boolean) => void;
}

/** The table its React owner holds; only this one carries rendered state. */
export interface CubbyTable<
  in out TData extends RowData,
> extends CubbyTableCore<TData> {
  /** The structural state the table owner renders from. */
  readonly state: Readonly<StructuralTableState>;
  Subscribe: CubbySubscribe;
}

export interface CubbyRow<in out TData extends RowData> {
  id: string;
  index: number;
  depth: number;
  original: TData;
  subRows: CubbyRow<TData>[];
  table: CubbyTableCore<TData>;
  /** Columns are heterogeneous, so a read by id must narrow its own value. */
  getValue: (columnId: string) => unknown;

  getVisibleCells: () => CubbyCell<TData>[];
  getStartVisibleCells: () => CubbyCell<TData>[];
  getCenterVisibleCells: () => CubbyCell<TData>[];
  getEndVisibleCells: () => CubbyCell<TData>[];

  getCanSelect: () => boolean;
  getIsSelected: () => boolean;
  getToggleSelectedHandler: (options?: {
    selectChildren?: boolean;
  }) => (event: unknown) => void;
  toggleSelected: (value?: boolean) => void;

  getCanExpand: () => boolean;
  getIsExpanded: () => boolean;
  getToggleExpandedHandler: () => () => void;
  toggleExpanded: (expanded?: boolean) => void;
}

export interface CubbyColumn<
  in out TData extends RowData,
  TValue extends CellData = CellData,
> {
  id: string;
  columnDef: CubbyColumnDef<TData, TValue>;
  accessorFn?: (row: TData, index: number) => TValue;

  getSize: () => number;
  resetSize: () => void;
  getCanResize: () => boolean;

  getCanHide: () => boolean;
  getIsVisible: () => boolean;
  toggleVisibility: (value?: boolean) => void;

  getCanPin: () => boolean;
  getIsPinned: () => ColumnPinningPosition;

  getIsFiltered: () => boolean;

  getCanSort: () => boolean;
  getFirstSortDir: () => SortDirection;
  getIsSorted: () => false | SortDirection;
  getSortIndex: () => number;
  getToggleSortingHandler: () => ((event: unknown) => void) | undefined;
  toggleSorting: (desc?: boolean, isMulti?: boolean) => void;
  clearSorting: () => void;
}

interface CubbyCell<
  in out TData extends RowData,
  TValue extends CellData = CellData,
> {
  id: string;
  column: CubbyColumn<TData, TValue>;
  row: CubbyRow<TData>;
  getValue: () => TValue;
  getContext: () => CubbyCellContext<TData, TValue>;
}

export interface CubbyCellContext<
  in out TData extends RowData,
  TValue extends CellData = CellData,
> {
  column: CubbyColumn<TData, TValue>;
  row: CubbyRow<TData>;
  table: CubbyTableCore<TData>;
  getValue: () => TValue;
}

export interface CubbyHeader<
  in out TData extends RowData,
  TValue extends CellData = CellData,
> {
  id: string;
  index: number;
  colSpan: number;
  isPlaceholder: boolean;
  column: CubbyColumn<TData, TValue>;
  getSize: () => number;
  getResizeHandler: () => (event: unknown) => void;
  getContext: () => CubbyHeaderContext<TData, TValue>;
}

interface CubbyHeaderGroup<in out TData extends RowData> {
  id: string;
  headers: CubbyHeader<TData>[];
}

interface CubbyHeaderContext<
  in out TData extends RowData,
  TValue extends CellData = CellData,
> {
  column: CubbyColumn<TData, TValue>;
  table: CubbyTableCore<TData>;
}

export type CubbyFilterFn<TData extends RowData> = (
  row: CubbyRow<TData>,
  columnId: string,
  // oxlint-disable-next-line typescript/no-explicit-any -- each filter owns its value type
  filterValue: any,
) => boolean;

type CubbySortFn<TData extends RowData> = (
  left: CubbyRow<TData>,
  right: CubbyRow<TData>,
  columnId: string,
) => number;

/** What a column declares beyond where its value comes from. */
interface CubbyColumnOptions<
  in out TData extends RowData,
  TValue extends CellData,
> {
  id?: string;
  header?: string | ((context: CubbyHeaderContext<TData, TValue>) => ReactNode);
  cell?: string | ((context: CubbyCellContext<TData, TValue>) => ReactNode);
  footer?: string | ((context: CubbyHeaderContext<TData, TValue>) => ReactNode);
  meta?: CubbyColumnMeta<TData>;

  size?: number;
  minSize?: number;
  maxSize?: number;
  enableResizing?: boolean;
  enableHiding?: boolean;
  enablePinning?: boolean;

  filterFn?:
    | "auto"
    | keyof typeof cubbyTableFeatures.filterFns
    | CubbyFilterFn<TData>;

  enableSorting?: boolean;
  sortDescFirst?: boolean;
  sortFn?:
    | "auto"
    | keyof typeof cubbyTableFeatures.sortFns
    | CubbySortFn<TData>;
  sortUndefined?: false | -1 | 1 | "first" | "last";
}

/** TanStack names a column by its id, a plain-text header, or an accessor key. */
type ColumnIdentity = { id: string } | { header: string };
type ColumnDefIdentity = ColumnIdentity | { accessorKey: string };

export type CubbyColumnDef<
  TData extends RowData,
  TValue extends CellData = CellData,
> = CubbyColumnOptions<TData, TValue> &
  ColumnDefIdentity & {
    accessorKey?: string;
    accessorFn?: (row: TData, index: number) => TValue;
    /** A header group's children. */
    columns?: readonly CubbyColumnDef<TData>[];
  };

export interface CubbyColumnHelper<in out TData extends RowData> {
  accessor: {
    <TKey extends keyof TData & string>(
      key: TKey,
      column: CubbyColumnOptions<TData, TData[TKey]>,
    ): CubbyColumnDef<TData, TData[TKey]>;
    <TValue extends CellData>(
      accessorFn: (row: TData, index: number) => TValue,
      column: CubbyColumnOptions<TData, TValue> & { id: string },
    ): CubbyColumnDef<TData, TValue>;
  };
  display: (
    column: CubbyColumnOptions<TData, unknown> & ColumnIdentity,
  ) => CubbyColumnDef<TData>;
}

/** Selection and live resize deltas have their own subscriptions in the grid. */
export function useCubbyTable<TData extends RowData>(
  options: CubbyTableOptions<TData>,
): CubbyTable<TData> {
  const tableOptions = useMemo(() => withUnpagedDefault(options), [options]);
  // SAFETY: `CubbyTableOptions` and `CubbyTable` name a subset of what this
  // table's registered features accept and return, over the same TData.
  return cubbyTableHook.useAppTable(
    tableOptions as AppTableOptions<TData>,
    cubbyStructuralTableStateSelector,
  ) as CubbyTable<TData>;
}

type AppTableOptions<TData extends RowData> = Parameters<
  typeof cubbyTableHook.useAppTable<TData>
>[0];

/**
 * The table owner renders row and column layout. Selection controls and resize
 * handles subscribe to their own atoms so they can update independently.
 */
function cubbyStructuralTableStateSelector(state: CubbyTableState) {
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

export function createCubbyColumnHelper<
  TData extends RowData,
>(): CubbyColumnHelper<TData> {
  // SAFETY: TanStack's helper returns the definition it is given beside its
  // accessor, which is what `CubbyColumnHelper` types over the same TData.
  return cubbyTableHook.createAppColumnHelper<TData>() as CubbyColumnHelper<TData>;
}

/** A row for a record outside the table's loaded data. */
export function constructCubbyRow<TData extends RowData>(
  table: CubbyTable<TData>,
  id: string,
  original: TData,
  index: number,
): CubbyRow<TData> {
  // SAFETY: every `CubbyTable` comes from `useCubbyTable`, so it is the
  // TanStack table `constructRow` reads its row prototype from, and `CubbyRow`
  // names a subset of the row that prototype carries.
  return constructRow(
    table as ReturnType<typeof cubbyTableHook.useAppTable<TData>>,
    id,
    original,
    index,
    0,
  ) as CubbyRow<TData>;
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
 * The sole boundary where heterogeneous definitions become one array.
 *
 * SAFETY: a collection only admits a `CubbyColumnDef<TData, TValue>` through
 * its generic collector. TanStack stores every definition with that captured
 * TValue but represents the outer list as one array, an existential type that
 * TypeScript cannot express. No caller may inspect TValue after this point.
 */
export function materializeCubbyColumns<TData extends RowData>(
  columns: CubbyColumnCollection<TData>,
): CubbyColumnDef<TData>[] {
  return columns.visit(
    (definition) =>
      // SAFETY: the generic collector captured this definition's TValue; TanStack
      // consumes the outer array opaquely and never exposes a cross-column TValue.
      definition as CubbyColumnDef<TData>,
  );
}
