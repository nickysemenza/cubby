import { useQueryClient } from "@tanstack/react-query";
import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { InfiniteScrollControls } from "~/entity/hooks/use-infinite-table-list";
import { useDebug } from "~/lib/hooks/use-debug";
import { useHydrated } from "~/lib/hooks/use-hydrated";

import { hasAdaptiveLayout, reportAdaptiveLayout } from "./adaptive-layout";
import {
  columnWidthVariables,
  resolvedTableColumnWidths,
} from "./column-layout";
import { buildColumnRenderCache } from "./column-render-cache";
import { useRowDensity } from "./density";
import type { CubbyTable as ITable } from "./table-features";
import { useDesktopGroupedRows } from "./use-desktop-grouped-rows";
import type { GroupConfig } from "./use-grouped-list";
import {
  renderedColumnFitScope,
  useRenderedColumnWidths,
} from "./use-rendered-column-widths";

/**
 * Marks which edges of the pane have columns scrolled past them; `table.css`
 * draws the pinned boundary and edge shadow from that. Written straight to the
 * DOM so horizontal scrolling never re-renders the table.
 */
function useScrollEdges(
  pane: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  rowHeight: number,
) {
  useEffect(() => {
    const element = pane.current;
    if (!enabled || !element) return;
    const wrapper = element.parentElement;
    let maxScrollLeft = 0;
    let top: boolean | undefined;
    let start: boolean | undefined;
    let end: boolean | undefined;
    let frame = 0;
    const update = () => {
      frame = 0;
      const scrollLeft = element.scrollLeft;
      const nextTop = element.scrollTop > 0;
      const nextStart = scrollLeft > 0;
      const nextEnd = scrollLeft < maxScrollLeft - 1;
      if (top !== nextTop) {
        top = nextTop;
        element.toggleAttribute("data-scroll-top", top);
      }
      if (start !== nextStart) {
        start = nextStart;
        element.toggleAttribute("data-scroll-edge-start", start);
        wrapper?.toggleAttribute("data-scroll-edge-start", start);
      }
      if (end !== nextEnd) {
        end = nextEnd;
        element.toggleAttribute("data-scroll-edge-end", end);
        wrapper?.toggleAttribute("data-scroll-edge-end", end);
      }
    };
    const measure = () => {
      maxScrollLeft = element.scrollWidth - element.clientWidth;
      wrapper?.style.setProperty(
        "--table-fade-top",
        `${element.offsetTop + rowHeight}px`,
      );
      schedule();
    };
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    measure();
    element.addEventListener("scroll", schedule, { passive: true });
    const observer = globalThis.ResizeObserver
      ? new ResizeObserver(measure)
      : null;
    observer?.observe(element);
    const content = element.querySelector("table");
    if (content) observer?.observe(content);
    return () => {
      element.removeEventListener("scroll", schedule);
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [pane, enabled, rowHeight]);
}

export function useDataTableController<TItem extends RowData>({
  table,
  embedded = false,
  workbenchTarget,
  infiniteScroll,
  groupConfig,
  detailRowIds,
  verticalAlign,
}: {
  /** A table inside a record page: single-line rows, grouped column kept. */
  embedded?: boolean;
  workbenchTarget: Element | null;
  table: ITable<TItem>;
  infiniteScroll?: InfiniteScrollControls;
  groupConfig?: GroupConfig;
  /** Rows whose full-width detail is open beneath them. */
  detailRowIds?: ReadonlySet<string>;
  verticalAlign: "top" | "middle";
}) {
  const { isDebugEnabled } = useDebug();
  const hydrated = useHydrated();
  const queryClient = useQueryClient();
  // Comfortable rows draw two lines and hide the columns their second line
  // draws (`secondLine`); dense rows draw one.
  const dConfig = useRowDensity({ embedded });

  const hasNextPage = infiniteScroll?.hasNextPage ?? false;
  const isFetchingNextPage = infiniteScroll?.isFetchingNextPage ?? false;
  const isFetchNextPageError = infiniteScroll?.isFetchNextPageError ?? false;
  // An embedded list passes no paging controls, but its rows still change over.
  const isTransitioning =
    infiniteScroll?.isTransitioning ??
    table.options.meta?.previousRows ??
    false;
  const hasDesktopInfiniteSentinel =
    !isTransitioning &&
    (hasNextPage || isFetchingNextPage || isFetchNextPageError);

  const { rows } = table.getRowModel();
  const rowKeys = useMemo(() => rows.map((row) => row.id), [rows]);

  const fitScope = renderedColumnFitScope(table);
  const userSizedKey = Object.keys(table.state.columnSizing ?? {})
    .sort()
    .join(",");
  const groupedKey = (
    table.options.meta?.grouping?.groupedColumnIds ?? []
  ).join(",");
  const secondLineKey =
    dConfig.lines === "double"
      ? table
          .getAllLeafColumns()
          .filter((column) => column.columnDef.meta?.secondLine)
          .map((column) => column.id)
          .join(",")
      : "";
  // Painted nowhere: columns a page list's section headers already state, and
  // those a two-line row draws on its second line. A record's own grouped table
  // keeps its grouped column to edit in place.
  const unpaintedColumns = useMemo<ReadonlySet<string>>(
    () =>
      new Set([
        ...(!embedded && groupedKey ? groupedKey.split(",") : []),
        ...(secondLineKey ? secondLineKey.split(",") : []),
      ]),
    [embedded, groupedKey, secondLineKey],
  );

  // Desktop group detection (server trusts ordering)
  const groupedItems = useDesktopGroupedRows(rows, groupConfig, detailRowIds);
  // Use the whole server group roster: later pages may contain open groups
  // whose headers have not rendered yet. Collapsed ancestors hide their groups.
  const hasOpenContent =
    !groupConfig ||
    groupConfig.groups.some(
      (group) =>
        !group.path.some((_, index) =>
          groupConfig.collapsed?.has(
            JSON.stringify(group.path.slice(0, index + 1)),
          ),
        ),
    );

  const tableContainerRef = useRef<HTMLDivElement>(null);
  const paneWrapperRef = useRef<HTMLDivElement>(null);
  const [paneMaxHeight, setPaneMaxHeight] = useState<number | null>(null);
  const [tableContainerWidth, setTableContainerWidth] = useState(0);

  // Read both axes before paint. The scrollport owns the available column
  // width, while the outer pane includes the toolbar and footer.
  useLayoutEffect(() => {
    const wrapper = paneWrapperRef.current;
    const pane = tableContainerRef.current;
    if (!wrapper || !pane) return;
    const measure = () => {
      const top = wrapper.getBoundingClientRect().top + window.scrollY;
      setPaneMaxHeight(Math.max(320, Math.round(window.innerHeight - top - 8)));
      const style = getComputedStyle(pane);
      setTableContainerWidth(
        Math.max(
          0,
          Math.round(
            pane.clientWidth -
              (parseFloat(style.paddingLeft) || 0) -
              (parseFloat(style.paddingRight) || 0),
          ),
        ),
      );
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = new ResizeObserver(measure);
    observer.observe(wrapper);
    observer.observe(pane);
    // Portaled tools can move the pane without resizing the pane itself.
    const band = workbenchTarget?.closest("[data-workbench-band]");
    if (band) observer.observe(band);
    return () => {
      window.removeEventListener("resize", measure);
      observer.disconnect();
    };
  }, [workbenchTarget]);

  const renderedWidths = useRenderedColumnWidths(
    table,
    tableContainerRef,
    fitScope,
    // Rows on their way in or out would fit the columns to the wrong values.
    hydrated && !isTransitioning,
  );
  // Automatic omissions are presentation only: do not feed them to the list
  // query. Include hidden columns here so they can return as the pane widens.
  const leaves = table.getAllLeafColumns();
  const sizing = table.state.columnSizing;
  const pinning = table.state.columnPinning;
  const adaptiveMeasurement = useMemo(() => {
    // No fit is possible during SSR or before the pane has a content box.
    if (tableContainerWidth <= 0 || !hasAdaptiveLayout(table)) return null;
    const columns = leaves.filter((column) => !unpaintedColumns.has(column.id));
    const { widths } = resolvedTableColumnWidths(
      columns,
      tableContainerWidth,
      new Set(Object.keys(sizing ?? {})),
      renderedWidths,
    );
    const pinned = new Set([
      ...(pinning?.start ?? []),
      ...(pinning?.end ?? []),
    ]);
    return {
      width: tableContainerWidth,
      columns: columns.map((column) => ({
        id: column.id,
        width: widths[column.id] ?? column.getSize(),
        required:
          pinned.has(column.id) ||
          column.columnDef.meta?.entityColumnRole === "identity" ||
          column.columnDef.meta?.entityColumnRole === "gallery" ||
          Boolean(sizing?.[column.id]),
      })),
    };
  }, [
    table,
    leaves,
    tableContainerWidth,
    sizing,
    pinning,
    renderedWidths,
    unpaintedColumns,
  ]);
  const lastAdaptiveWidth = useRef(0);
  const restoreHorizontal = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!adaptiveMeasurement) return;
    const pane = tableContainerRef.current;
    const report = () => {
      // Never remove a focused cell or editor during a resize or fit update.
      if (pane?.contains(document.activeElement)) return;
      const previousWidth = lastAdaptiveWidth.current;
      if (
        pane &&
        previousWidth > 0 &&
        tableContainerWidth < previousWidth &&
        restoreHorizontal.current === null
      )
        restoreHorizontal.current = pane.scrollLeft;
      if (
        pane &&
        tableContainerWidth > previousWidth &&
        restoreHorizontal.current !== null
      ) {
        const left = restoreHorizontal.current;
        restoreHorizontal.current = null;
        requestAnimationFrame(() => {
          pane.scrollLeft = left;
        });
      }
      lastAdaptiveWidth.current = tableContainerWidth;
      reportAdaptiveLayout(table, adaptiveMeasurement);
    };
    const afterFocus = () => queueMicrotask(report);
    report();
    pane?.addEventListener("focusout", afterFocus);
    return () => pane?.removeEventListener("focusout", afterFocus);
  }, [table, tableContainerRef, tableContainerWidth, adaptiveMeasurement]);
  const columnSizesKey = table
    .getVisibleLeafColumns()
    .map((column) => `${column.id}:${column.getSize()}`)
    .join(",");

  const styles = useMemo(
    () => ({
      table:
        "border-separate border-spacing-0 text-sm leading-(--table-cell-leading) tabular-nums",
      header:
        "h-(--table-header-height) border-hairline-strong border-b bg-card px-2 py-0 font-medium text-xs text-muted-foreground",

      cell: cn(
        dConfig.cellClass,
        // text-ellipsis gives every plain-text cell a real "…" instead of a
        // hard clip; decorated cells truncate inside CellFrame's value slot.
        "overflow-hidden text-ellipsis",
        verticalAlign === "top" ? "align-top" : "align-middle",
      ),
      row: cn(
        dConfig.rowClass,
        "table-row-hover border-b border-hairline-soft",
      ),
      sortIcon: "h-3 w-3",
    }),
    [dConfig.cellClass, dConfig.rowClass, verticalAlign],
  );

  // Signature of currently-visible columns so memoized rows re-render when the
  // user toggles or reorders columns (row.original alone wouldn't change).
  const paintedColumns = table
    .getVisibleLeafColumns()
    .filter((column) => !unpaintedColumns.has(column.id));
  const columnsKey = paintedColumns.map((column) => column.id).join(",");
  const columnPinningKey = [
    ...(table.state.columnPinning?.start ?? []),
    "|",
    ...(table.state.columnPinning?.end ?? []),
  ].join(",");
  const columnCache = useMemo(
    () =>
      buildColumnRenderCache(table, queryClient, styles.cell, unpaintedColumns),
    // oxlint-disable-next-line react/exhaustive-deps -- layout keys track column visibility, pinning, sizing and options on the table
    [
      table,
      table.options.columns,
      queryClient,
      styles.cell,
      unpaintedColumns,
      columnsKey,
      columnPinningKey,
      columnSizesKey,
    ],
  );
  useScrollEdges(tableContainerRef, hydrated, dConfig.row);
  const columnSizeVars = useMemo(
    () =>
      // Columns a person resized (or a saved view sized) keep exactly that
      // width; pane slack only flows to the rest.
      columnWidthVariables(
        table.getVisibleLeafColumns(),
        tableContainerWidth,
        new Set(userSizedKey ? userSizedKey.split(",") : []),
        renderedWidths,
        unpaintedColumns,
      ),
    // oxlint-disable-next-line react/exhaustive-deps -- scalar signatures stand in for TanStack's fresh column array
    [
      columnSizesKey,
      tableContainerWidth,
      userSizedKey,
      renderedWidths,
      unpaintedColumns,
    ],
  );

  // Columns the table actually renders. Use VISIBLE leaves: getAllColumns()
  // counts hidden columns too, so a colSpan built from it exceeds the rendered
  // column count and the browser invents a phantom trailing column that steals
  // table width — the "empty right half" bug under table-fixed. Shared by the
  // status rows and the virtualizer spacer rows below. +1 for the spacer.
  const colSpan = paintedColumns.length + 1 + (isDebugEnabled ? 1 : 0);
  // Cell renderers may intentionally read ref-backed async state outside the
  // row object. Keep that dependency explicit for memoized render surfaces.
  const rowContentVersion = table.options.meta?.rowContentVersion;

  return {
    rowKeys,
    groupedItems,
    hasDesktopInfiniteSentinel,
    hasOpenContent,
    unpaintedColumns,
    colSpan,
    paintedColumns,
    columnsKey,
    columnCache,
    columnSizeVars,
    dConfig,
    isDebugEnabled,
    isFetchingNextPage,
    isFetchNextPageError,
    isTransitioning,
    rows,
    rowContentVersion,
    scrollRestorationId: table.options.meta?.scrollRestorationId,
    styles,
    tableContainerRef,
    tableContainerWidth,
    paneWrapperRef,
    paneMaxHeight,
  };
}
