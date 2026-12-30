import type {
  ColumnFiltersState,
  ColumnVisibilityState,
  ExpandedState,
  OnChangeFn,
  RowData,
  RowSelectionState,
  SortingState,
} from "@tanstack/react-table";
import { useMemo } from "react";

import { useTableColumnLayout } from "./column-layout";
import {
  type CubbyColumnCollection,
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "./table-features";

/** A bounded list or recursive tree: client filtering/sorting, shared layout, no URL ownership. */
export function useLocalTable<T extends RowData>({
  rows,
  columns,
  getRowId,
  getSubRows,
  expanded,
  onExpandedChange,
  initialExpanded,
  search,
  columnFilters,
  onColumnFiltersChange,
  rowContentVersion,
  totalCount = rows.length,
  selection,
  initialVisibility,
  initialSorting,
  pageSize,
}: {
  rows: readonly T[];
  columns: CubbyColumnCollection<T>;
  getRowId: (row: T, index: number) => string;
  getSubRows?: (row: T) => T[] | undefined;
  expanded?: ExpandedState;
  onExpandedChange?: OnChangeFn<ExpandedState>;
  initialExpanded?: ExpandedState;
  search?: { text: (row: T) => string; placeholder: string };
  columnFilters?: ColumnFiltersState;
  onColumnFiltersChange?: OnChangeFn<ColumnFiltersState>;
  rowContentVersion?: unknown;
  /** A larger source total suppresses local counts that could imply full coverage. */
  totalCount?: number;
  initialVisibility?: ColumnVisibilityState;
  initialSorting?: SortingState;
  /** Rows on each page; the table default when omitted. */
  pageSize?: number;
  selection?: {
    rowSelection: RowSelectionState;
    canSelect?: (row: T) => boolean;
    onRowSelectionChange: OnChangeFn<RowSelectionState>;
  };
}) {
  const searchableColumns = useMemo(() => {
    if (!search) return columns;
    const helper = createCubbyColumnHelper<T>();
    return createCubbyColumnCollection<T>((add) => {
      columns.visit(add);
      // Search spans the row, rather than pretending one displayed field owns it.
      // Keep its accessor out of both the grid and the column-visibility menu.
      add(
        helper.accessor(search.text, {
          id: "_search",
          header: "Search",
          enableSorting: false,
          enableHiding: false,
          filterFn: "includesString",
        }),
      );
    });
  }, [columns, search]);
  const initialColumnVisibility = useMemo(() => {
    const visibility: ColumnVisibilityState = { ...initialVisibility };
    if (search) visibility._search = false;
    return visibility;
  }, [search, initialVisibility]);
  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns: searchableColumns,
    initialColumnVisibility,
  });
  const primarySearch = useMemo(
    () =>
      search ? { key: "_search", placeholder: search.placeholder } : undefined,
    [search],
  );
  return useCubbyTable({
    data: rows,
    columns: tableColumns,
    getRowId,
    ...(getSubRows
      ? {
          getSubRows,
          filterFromLeafRows: true,
          paginateExpandedRows: false,
          ...(expanded !== undefined ? { autoResetExpanded: false } : {}),
        }
      : {}),
    enableRowSelection: selection?.canSelect
      ? (row) => selection.canSelect?.(row.original) === true
      : Boolean(selection),
    meta: {
      defaultLayout,
      primarySearch,
      rowContentVersion,
      completeLocalData: totalCount === rows.length,
    },
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
      columnVisibility: defaultLayout.columnVisibility,
      ...(initialExpanded !== undefined ? { expanded: initialExpanded } : {}),
      ...(initialSorting !== undefined ? { sorting: initialSorting } : {}),
      ...(pageSize !== undefined
        ? { pagination: { pageIndex: 0, pageSize } }
        : {}),
    },
    state: {
      ...(columnFilters ? { columnFilters } : {}),
      ...(selection ? { rowSelection: selection.rowSelection } : {}),
      ...(expanded !== undefined ? { expanded } : {}),
    },
    ...(selection
      ? { onRowSelectionChange: selection.onRowSelectionChange }
      : {}),
    ...(onColumnFiltersChange ? { onColumnFiltersChange } : {}),
    ...(onExpandedChange ? { onExpandedChange } : {}),
  });
}
