import type {
  ColumnVisibilityState,
  ExpandedState,
  OnChangeFn,
  RowData,
  RowSelectionState,
} from "@tanstack/react-table";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { TableStateReturn } from "~/entity/table/use-table-state";

import {
  followDefaultColumnOrder,
  useTableColumnLayout,
} from "./column-layout";
import type { FilterBarField } from "./filter-bar-core";
import {
  type CubbyColumnCollection,
  type CubbyRow,
  type CubbyTable,
  useCubbyTable,
} from "./table-features";
import type { CubbyTableMeta, ServerTotals } from "./table-meta";

interface UseTableConfigOptions<TData extends RowData> {
  data: TData[];
  columns: CubbyColumnCollection<TData>;
  tableState: TableStateReturn;
  totalCount?: number;
  manualPagination?: boolean;
  manualSorting?: boolean;
  manualFiltering?: boolean;
  /** Disable column sorting entirely (hides header arrows + click). Default: enabled. */
  enableSorting?: boolean;
  getRowId?: (row: TData) => string;
  /**
   * `true`/`false` for the whole table, or a predicate for a heterogeneous
   * tree where only some rows belong to the entity the bulk actions target.
   */
  enableRowSelection?: boolean | ((row: CubbyRow<TData>) => boolean);
  rowSelection?: RowSelectionState;
  onRowSelectionChange?: OnChangeFn<RowSelectionState>;
  /** Columns hidden by default (user can toggle via View menu) */
  initialColumnVisibility?: Record<string, boolean>;
  /**
   * Controlled column visibility for a non-persisted table. When provided together with
   * `onColumnVisibilityChange`, the internal useState fallback is bypassed.
   */
  columnVisibility?: ColumnVisibilityState;
  onColumnVisibilityChange?: OnChangeFn<ColumnVisibilityState>;
  /** Column ids that lead the default order; the rest follow as declared. */
  columnPriority?: readonly string[];
  /** A server default may arrive after mount. Keep the member's own order. */
  followColumnDefaults?: boolean;
  listActions?: readonly string[];
  /**
   * Columns transiently hidden because an active exact grouping already states
   * their value in every section header. Re-appear immediately on ungroup and
   * stay overridable by explicit user toggles without marking layout customized.
   */
  autoHiddenColumns?: readonly string[];
  /**
   * Stable id for the desktop scroll pane (see `table-meta.ts`). Omit for a
   * table with no scroll-restoration need.
   */
  scrollRestorationId?: string;
  /**
   * Server-computed totals over the FULL filtered set, surfaced to footer
   * renderers via table meta — client rows only cover loaded pages.
   */
  serverTotals?: ServerTotals;
  /** Unselected matching records inside collapsed folded Product groups. */
  closedGroupUnselectedCount?: number;
  /** Filters-menu fields for declared filters no column hosts. */
  filterFields?: readonly FilterBarField[];
  /**
   * Changes when cells read render-time state that does not live on
   * `row.original` and has no per-cell subscription.
   * RTable forwards it to its memoized desktop and mobile row renderers.
   */
  rowContentVersion?: unknown;
  valueChangeScope?: string;
  /** Rows of the query being replaced; see `CubbyTableMeta`. */
  previousRows?: boolean;
  /** All rows are loaded; see `CubbyTableMeta`. */
  completeLocalData?: boolean;
  /** Group by choices the column header menus offer; see `CubbyTableMeta`. */
  grouping?: CubbyTableMeta["grouping"];
  sortFields?: CubbyTableMeta["sortFields"];
  /**
   * Opt-in expandable tree support. Return a row's children to render nested
   * sub-rows. The shared v9 feature bundle includes the expanded row model;
   * without `getSubRows`, no table data is expandable.
   */
  getSubRows?: (row: TData) => TData[] | undefined;
  /**
   * Keep a parent visible when a descendant leaf matches the active filter.
   * TanStack default is `true`; only forwarded when explicitly set.
   */
  filterFromLeafRows?: boolean;
  /** Paginate expanded sub-rows alongside parents. TanStack default `true`. */
  paginateExpandedRows?: boolean;
  /** Reset expanded state when data/filters change. TanStack default `true`. */
  autoResetExpanded?: boolean;
  /** Whether a row offers expansion before its sub-rows are loaded. */
  getRowCanExpand?: (row: CubbyRow<TData>) => boolean;
  /** Controlled expansion, for trees that read children on expand. */
  expanded?: ExpandedState;
  onExpandedChange?: OnChangeFn<ExpandedState>;
}

export function useTableConfig<TData extends RowData>({
  data,
  columns,
  tableState,
  totalCount,
  manualPagination = true,
  manualSorting = true,
  manualFiltering = true,
  enableSorting,
  getRowId,
  enableRowSelection,
  rowSelection,
  onRowSelectionChange,
  initialColumnVisibility,
  columnVisibility: controlledVisibility,
  onColumnVisibilityChange: controlledOnVisibilityChange,
  columnPriority,
  followColumnDefaults,
  listActions,
  autoHiddenColumns,
  scrollRestorationId,
  serverTotals,
  closedGroupUnselectedCount,
  filterFields,
  rowContentVersion,
  valueChangeScope,
  previousRows,
  completeLocalData,
  grouping,
  sortFields,
  getSubRows,
  filterFromLeafRows,
  paginateExpandedRows,
  autoResetExpanded,
  getRowCanExpand,
  expanded,
  onExpandedChange,
}: UseTableConfigOptions<TData>): CubbyTable<TData> {
  const {
    sorting,
    setSorting,
    columnFilters: allFilters,
    setColumnFilters,
    pagination,
    setPagination,
  } = tableState;

  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns,
    initialColumnVisibility,
    priority: columnPriority,
  });
  // A filter with no column (a relation scope, the primary search) reaches
  // the server through `tableState`. Only the client filtered row model
  // resolves filter ids to columns — warning `Column with id '<x>' does not
  // exist` for each miss on every render — so a client-filtered table gets
  // the column-hosted filters alone. Its setter still receives every filter.
  const columnFilters = useMemo(() => {
    if (manualFiltering) return allFilters;
    const leafIds = new Set(defaultLayout.columnOrder);
    const hosted = allFilters.filter((filter) => leafIds.has(filter.id));
    return hosted.length === allFilters.length ? allFilters : hosted;
  }, [allFilters, defaultLayout.columnOrder, manualFiltering]);
  const [internalVisibility, setInternalVisibility] = useState<
    Record<string, boolean>
  >(defaultLayout.columnVisibility);
  const baseVisibility = controlledVisibility ?? internalVisibility;
  const setBaseVisibility =
    controlledOnVisibilityChange ?? setInternalVisibility;
  // Grouped columns a member asked to see anyway.
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const autoHiddenKey = autoHiddenColumns?.join("\0") ?? "";
  const autoHiddenSet = useMemo(
    () =>
      new Set(autoHiddenKey ? autoHiddenKey.split("\0").filter(Boolean) : []),
    [autoHiddenKey],
  );
  const columnVisibility = useMemo(() => {
    const hidden = [...autoHiddenSet].filter(
      (id) => !revealed.has(id) && baseVisibility[id] !== false,
    );
    return hidden.length === 0
      ? baseVisibility
      : {
          ...baseVisibility,
          ...Object.fromEntries(hidden.map((id) => [id, false])),
        };
  }, [autoHiddenSet, baseVisibility, revealed]);
  const visibilityStateRef = useRef({
    base: baseVisibility,
    revealed,
    autoHidden: autoHiddenSet,
  });
  useLayoutEffect(() => {
    visibilityStateRef.current = {
      base: baseVisibility,
      revealed,
      autoHidden: autoHiddenSet,
    };
  }, [autoHiddenSet, baseVisibility, revealed]);
  // Only what a change touched is the member's choice: writing the whole
  // painted state back would keep a grouped column hidden after ungrouping.
  const setColumnVisibility = useCallback<OnChangeFn<ColumnVisibilityState>>(
    (updater) => {
      const current = visibilityStateRef.current;
      const hidden = [...current.autoHidden].filter(
        (id) => !current.revealed.has(id) && current.base[id] !== false,
      );
      const effective =
        hidden.length === 0
          ? current.base
          : {
              ...current.base,
              ...Object.fromEntries(hidden.map((id) => [id, false])),
            };
      const next = typeof updater === "function" ? updater(effective) : updater;
      const changes = Object.fromEntries(
        [...new Set([...Object.keys(next), ...Object.keys(effective)])]
          .filter((id) => (next[id] !== false) !== (effective[id] !== false))
          .map((id) => [id, next[id] !== false]),
      );
      const nextRevealed = new Set(current.revealed);
      for (const [id, visible] of Object.entries(changes)) {
        if (visible) {
          if (current.autoHidden.has(id)) nextRevealed.add(id);
        } else {
          nextRevealed.delete(id);
        }
      }
      visibilityStateRef.current = {
        base: { ...current.base, ...changes },
        revealed: nextRevealed,
        autoHidden: current.autoHidden,
      };
      setRevealed(nextRevealed);
      setBaseVisibility((previous) => ({ ...previous, ...changes }));
    },
    [setBaseVisibility],
  );
  const memberVisibility = useMemo(
    () => ({
      current: baseVisibility,
      replace: (next: ColumnVisibilityState) => {
        const empty = new Set<string>();
        visibilityStateRef.current = {
          ...visibilityStateRef.current,
          base: next,
          revealed: empty,
        };
        setRevealed(empty);
        setBaseVisibility(next);
      },
    }),
    [baseVisibility, setBaseVisibility],
  );

  // Memoize table options to prevent recreating on every render
  const tableOptions = useMemo(() => {
    const meta: CubbyTableMeta = {
      defaultLayout,
      memberVisibility,
      scrollRestorationId,
      listActions,
      ...(serverTotals ? { serverTotals } : {}),
      ...(closedGroupUnselectedCount ? { closedGroupUnselectedCount } : {}),
      ...(filterFields?.length ? { filterFields } : {}),
      ...(rowContentVersion !== undefined ? { rowContentVersion } : {}),
      ...(valueChangeScope !== undefined ? { valueChangeScope } : {}),
      // Another query's rows are replaced, not changed.
      ...(previousRows
        ? { previousRows, valueChangeScope: "previous rows" }
        : {}),
      ...(completeLocalData ? { completeLocalData } : {}),
      ...(grouping ? { grouping } : {}),
      ...(sortFields ? { sortFields } : {}),
    };

    const state = {
      sorting,
      columnFilters,
      pagination,
      columnVisibility,
      ...(rowSelection ? { rowSelection } : {}),
      ...(expanded ? { expanded } : {}),
    };

    return {
      data,
      columns: tableColumns,
      onPaginationChange: setPagination,
      onSortingChange: setSorting,
      onColumnFiltersChange: setColumnFilters,
      onColumnVisibilityChange: setColumnVisibility,
      // TanStack Table (v9) owns columnOrder/columnPinning/columnSizing
      // uncontrolled after mount — this only seeds them; a drag, pin, or
      // resize action calls `table.setColumnOrder`/etc. directly and TanStack
      // keeps that in its own state from then on.
      initialState: {
        columnOrder: defaultLayout.columnOrder,
        columnPinning: defaultLayout.columnPinning,
      },
      manualSorting,
      manualFiltering,
      manualPagination,
      // Multi-sort: shift-click stacks columns (isMultiSortEvent default).
      // sortDescFirst:false preserves the asc-first click cycle on numeric
      // columns; enableSortingRemoval gives asc → desc → clear (cleared falls
      // back to the entity default server-side via buildSortsParams).
      enableMultiSort: true,
      maxMultiSortColCount: 3,
      enableSortingRemoval: true,
      sortDescFirst: false,
      rowCount: totalCount,
      meta,
      enableRowRangeSelection: true,
      state,
      ...(enableSorting !== undefined ? { enableSorting } : {}),
      ...(getRowId ? { getRowId } : {}),
      ...(enableRowSelection !== undefined ? { enableRowSelection } : {}),
      ...(onRowSelectionChange ? { onRowSelectionChange } : {}),
      ...(getSubRows ? { getSubRows } : {}),
      ...(filterFromLeafRows !== undefined ? { filterFromLeafRows } : {}),
      ...(paginateExpandedRows !== undefined ? { paginateExpandedRows } : {}),
      ...(autoResetExpanded !== undefined ? { autoResetExpanded } : {}),
      ...(getRowCanExpand ? { getRowCanExpand } : {}),
      ...(onExpandedChange ? { onExpandedChange } : {}),
    };
  }, [
    data,
    tableColumns,
    defaultLayout,
    memberVisibility,
    scrollRestorationId,
    listActions,
    sorting,
    setSorting,
    columnFilters,
    setColumnFilters,
    columnVisibility,
    setColumnVisibility,
    pagination,
    setPagination,
    manualSorting,
    manualFiltering,
    manualPagination,
    enableSorting,
    totalCount,
    serverTotals,
    closedGroupUnselectedCount,
    filterFields,
    rowContentVersion,
    valueChangeScope,
    previousRows,
    completeLocalData,
    grouping,
    sortFields,
    getRowId,
    enableRowSelection,
    rowSelection,
    onRowSelectionChange,
    getSubRows,
    filterFromLeafRows,
    paginateExpandedRows,
    autoResetExpanded,
    getRowCanExpand,
    expanded,
    onExpandedChange,
  ]);

  const table = useCubbyTable<TData>(tableOptions);
  const previousOrder = useRef(defaultLayout.columnOrder);
  useLayoutEffect(() => {
    const prior = previousOrder.current;
    const next = defaultLayout.columnOrder;
    previousOrder.current = next;
    if (!followColumnDefaults || next === prior) return;
    followDefaultColumnOrder(table, prior, next);
  }, [defaultLayout.columnOrder, followColumnDefaults, table]);
  return table;
}
