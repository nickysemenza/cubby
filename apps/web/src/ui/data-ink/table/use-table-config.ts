import type {
  ColumnVisibilityState,
  ExpandedState,
  OnChangeFn,
  RowData,
  RowSelectionState,
} from "@tanstack/react-table";
import { useCallback, useMemo, useRef, useState } from "react";

import type { TableStateReturn } from "~/entity/table/use-table-state";

import {
  adaptiveVisibility,
  bindAdaptiveLayout,
  type AdaptiveMeasurement,
} from "./adaptive-layout";
import { useTableColumnLayout } from "./column-layout";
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
  adaptiveColumns?: {
    priority: readonly string[];
    forceVisible: readonly string[];
  };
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
  adaptiveColumns,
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
    priority: adaptiveColumns?.priority,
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
  const [measurement, setMeasurement] = useState<AdaptiveMeasurement | null>(
    null,
  );
  const [adaptiveEnabled, setAdaptiveEnabled] = useState(true);
  const [userCustomized, setUserCustomized] = useState(false);
  const [overrides, setOverrides] = useState<ColumnVisibilityState>({});
  const applyingLayout = useRef(false);
  const autoHiddenKey = autoHiddenColumns?.length
    ? autoHiddenColumns.join("\0")
    : "";
  const effectiveBaseVisibility = useMemo(() => {
    if (!autoHiddenKey) return baseVisibility;
    const ids = autoHiddenKey.split("\0");
    let changed = false;
    const next: ColumnVisibilityState = { ...baseVisibility };
    for (const id of ids) {
      if (overrides[id] === true) continue;
      if (next[id] !== false) {
        next[id] = false;
        changed = true;
      }
    }
    return changed ? next : baseVisibility;
  }, [autoHiddenKey, baseVisibility, overrides]);
  const columnVisibility = useMemo(
    () =>
      adaptiveColumns && adaptiveEnabled
        ? adaptiveVisibility(
            measurement,
            effectiveBaseVisibility,
            {
              ...Object.fromEntries(
                adaptiveColumns.forceVisible.map((id) => [id, true]),
              ),
              ...overrides,
            },
            adaptiveColumns.priority,
          )
        : effectiveBaseVisibility,
    [
      adaptiveColumns,
      adaptiveEnabled,
      effectiveBaseVisibility,
      measurement,
      overrides,
    ],
  );
  const setColumnVisibility = useCallback<OnChangeFn<ColumnVisibilityState>>(
    (updater) => {
      const next =
        typeof updater === "function" ? updater(columnVisibility) : updater;
      if (!adaptiveColumns || applyingLayout.current) {
        applyingLayout.current = false;
        setBaseVisibility(next);
        return;
      }
      const changes: ColumnVisibilityState = {};
      for (const id of new Set([
        ...Object.keys(next),
        ...Object.keys(columnVisibility),
      ])) {
        if ((next[id] !== false) !== (columnVisibility[id] !== false))
          changes[id] = next[id] !== false;
      }
      if (Object.keys(changes).length > 0) setUserCustomized(true);
      setOverrides((previous) => ({ ...previous, ...changes }));
      setBaseVisibility((previous) => ({ ...previous, ...changes }));
    },
    [adaptiveColumns, columnVisibility, setBaseVisibility],
  );

  // Memoize table options to prevent recreating on every render
  const tableOptions = useMemo(() => {
    const meta: CubbyTableMeta = {
      defaultLayout,
      scrollRestorationId,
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
    scrollRestorationId,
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
  if (adaptiveColumns) {
    bindAdaptiveLayout(table, {
      report: (next) =>
        setMeasurement((previous) =>
          JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
        ),
      applyLayout: (isDefault) => {
        applyingLayout.current = true;
        setAdaptiveEnabled(isDefault);
        setUserCustomized(!isDefault);
        setOverrides({});
      },
      customization: () => ({
        visibility: baseVisibility,
        customized: userCustomized,
      }),
    });
  }
  return table;
}
