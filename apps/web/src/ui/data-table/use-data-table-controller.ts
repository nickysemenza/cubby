import { useElementScrollRestoration } from "@tanstack/react-router";
import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useDebug } from "~/ui/hooks/use-debug";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { useIsMobile } from "~/ui/hooks/use-mobile";

import type { InfiniteScrollControls } from "../../entity/hooks/use-infinite-table-list";
import {
  columnWidthVariables,
  emptyColumnIds,
  TABLE_CUE_WIDTH_VARIABLE,
} from "./column-layout";
import { rowDensity, type RowLines, useRowDensity } from "./density";
import { useTableVirtualizer } from "./hooks/use-table-virtualizer";
import { useInfinitePrefetch } from "./infinite-prefetch";
import { publishColumnCue } from "./table-column-cue";
import type { CubbyTable as ITable, CubbyRow as Row } from "./table-features";
import { useCellSelection } from "./use-cell-selection";
import { useDesktopGroupedRows } from "./use-desktop-grouped-rows";
import type { GroupConfig } from "./use-grouped-list";
import {
  renderedColumnFitScope,
  useRenderedColumnWidths,
} from "./use-rendered-column-widths";

/**
 * The unpinned header cells past the pane's visible end, or under the
 * end-pinned columns or the cue drawn over the header row's end: what
 * "+N columns ›" counts.
 */
function columnsPastEnd(pane: HTMLElement) {
  const headers = pane.querySelectorAll<HTMLElement>(
    "thead tr:first-child > th[data-column-id]",
  );
  let pinned = 0;
  for (const header of headers)
    if (header.dataset.pinned === "end") pinned += header.offsetWidth;
  const cue =
    Number.parseFloat(pane.style.getPropertyValue(TABLE_CUE_WIDTH_VARIABLE)) ||
    0;
  const end = pane.getBoundingClientRect().right - Math.max(pinned, cue);
  let count = 0;
  for (const header of headers)
    if (
      header.dataset.pinned === undefined &&
      header.getBoundingClientRect().right > end + 1
    )
      count += 1;
  return count;
}

/**
 * Marks which edges of the pane have columns scrolled past them; `table.css`
 * draws the pinned boundary and edge shadow from that, and the column cue
 * counts the columns past the end. Written straight to the DOM (and the cue's
 * store) so horizontal scrolling never re-renders the table.
 */
function useScrollEdges(
  pane: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  table: WeakKey,
) {
  useEffect(() => {
    const element = pane.current;
    if (!enabled || !element) return;
    const update = () => {
      element.parentElement?.style.setProperty(
        "--table-fade-top",
        `${element.offsetTop + rowDensity().row}px`,
      );
      const start = element.scrollLeft > 0;
      const end =
        element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
      element.toggleAttribute("data-scroll-top", element.scrollTop > 0);
      element.parentElement?.toggleAttribute("data-scroll-edge-start", start);
      element.parentElement?.toggleAttribute("data-scroll-edge-end", end);
      element.toggleAttribute("data-scroll-edge-start", start);
      element.toggleAttribute("data-scroll-edge-end", end);
      publishColumnCue(table, {
        pane: element,
        after: end ? columnsPastEnd(element) : 0,
      });
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    const observer = globalThis.ResizeObserver
      ? new ResizeObserver(update)
      : null;
    observer?.observe(element);
    const content = element.querySelector("table");
    if (content) observer?.observe(content);
    return () => {
      element.removeEventListener("scroll", update);
      observer?.disconnect();
      publishColumnCue(table, { pane: null, after: 0 });
    };
  }, [pane, enabled, table]);
}

export function useDataTableController<TItem extends RowData>({
  table,
  embedded = false,
  infiniteScroll,
  groupConfig,
  detailRowIds,
  retainedItemKey,
  verticalAlign,
  onRowClick,
  rowLines = "single",
}: {
  /** A table inside a record page: single-line rows, grouped column kept. */
  embedded?: boolean;
  table: ITable<TItem>;
  infiniteScroll?: InfiniteScrollControls;
  groupConfig?: GroupConfig;
  /** Rows whose full-width detail is open beneath them. */
  detailRowIds?: ReadonlySet<string>;
  retainedItemKey?: string | null;
  verticalAlign: "top" | "middle";
  /** Row-open handler — used by cell selection's Cmd/Ctrl+Enter. */
  onRowClick?: (row: Row<TItem>) => void;
  /** Two-line rows hide the columns their second line draws (`secondLine`). */
  rowLines?: RowLines;
}) {
  const { isDebugEnabled } = useDebug();
  const isMobile = useIsMobile();
  // Rows render from whatever the read holds on both sides: a page list's
  // loader awaits its first page during SSR and a streamed section suspends
  // on it, so the hydrating render sees the server's data. A caller whose read
  // can settle between the server render and hydration passes
  // `useHydratedLoading`. The server cannot see the viewport, so until
  // hydration the desktop pane and the phone list both render (CSS shows one)
  // and desktop-only measurement waits.
  const hydrated = useHydrated();
  const dConfig = useRowDensity({ lines: rowLines, embedded });

  const hasNextPage = infiniteScroll?.hasNextPage ?? false;
  const isFetchingNextPage = infiniteScroll?.isFetchingNextPage ?? false;
  const isTransitioning = infiniteScroll?.isTransitioning ?? false;
  const hasInfiniteScroll = infiniteScroll != null;
  const hasDesktopInfiniteSentinel =
    !isMobile &&
    hasInfiniteScroll &&
    !isTransitioning &&
    (hasNextPage || isFetchingNextPage);

  const { rows } = table.getRowModel();
  const rowKeys = useMemo(() => rows.map((row) => row.id), [rows]);

  const fitScope = renderedColumnFitScope(table);
  const userSizedKey = Object.keys(table.state.columnSizing ?? {})
    .sort()
    .join(",");
  const [revealedEmpty, setRevealedEmpty] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const measuredEmptyColumns = useMemo(
    () => emptyColumnIds(table, rows),
    // oxlint-disable-next-line react/exhaustive-deps -- fitScope and the content version stand in for the table and row state emptiness reads
    [
      table,
      rows,
      fitScope,
      userSizedKey,
      table.state.columnPinning,
      table.options.meta?.rowContentVersion,
    ],
  );
  // Stable through live filter edits: placeholder rows and a momentarily empty
  // result say nothing new about a column, so the prior set stands and the grid
  // does not reflow under the person typing.
  const settledEmptyRef = useRef<ReadonlySet<string>>(measuredEmptyColumns);
  if (!isTransitioning && rows.length > 0)
    settledEmptyRef.current = measuredEmptyColumns;
  const settledEmpty = settledEmptyRef.current;
  const emptyKey = [...settledEmpty]
    .filter((id) => !revealedEmpty.has(id))
    .sort()
    .join(",");
  const groupedKey = (
    table.options.meta?.grouping?.groupedColumnIds ?? []
  ).join(",");
  const emptyColumns = useMemo(
    () => (emptyKey ? emptyKey.split(",") : []),
    [emptyKey],
  );
  const secondLineKey =
    dConfig.lines === "double"
      ? table
          .getAllLeafColumns()
          .filter((column) => column.columnDef.meta?.secondLine)
          .map((column) => column.id)
          .join(",")
      : "";
  // Painted nowhere: the empty columns, those a page list's section headers
  // already state, and those a two-line row draws on its second line. A
  // record's own grouped table keeps its grouped column to edit in place.
  const unpaintedColumns = useMemo<ReadonlySet<string>>(
    () =>
      new Set([
        ...emptyColumns,
        ...(!embedded && groupedKey ? groupedKey.split(",") : []),
        ...(secondLineKey ? secondLineKey.split(",") : []),
      ]),
    [emptyColumns, embedded, groupedKey, secondLineKey],
  );
  const revealEmptyColumns = useCallback((columnIds: readonly string[]) => {
    setRevealedEmpty((previous) => new Set([...previous, ...columnIds]));
  }, []);
  const resetRevealedEmpty = useCallback(() => setRevealedEmpty(new Set()), []);
  useEffect(() => {
    publishColumnCue(table, {
      empty: emptyColumns,
      reveal: revealEmptyColumns,
      reset: resetRevealedEmpty,
    });
  }, [table, emptyColumns, revealEmptyColumns, resetRevealedEmpty]);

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

  // Pane scroll restoration. The pane carries `data-scroll-restoration-id`
  // (see Table.tsx) so the router snapshots its offset against a stable
  // selector rather than a positional nth-child path that shifts as the chrome
  // above it renders. Read here rather than inside useTableVirtualizer so that
  // hook stays router-free and unit-testable.
  const scrollRestorationId = table.options.meta?.scrollRestorationId;
  const restorationEntry = useElementScrollRestoration({
    // An unkeyed (in-memory) table has no stable id; "" makes the lookup miss
    // and fall through to a 0 offset rather than restoring the wrong pane.
    id: scrollRestorationId ?? "",
  });

  // Pane virtualization: pane/toolbar refs + measurement, the virtualizer
  // instance, and the grouped-vs-flat index math.
  const {
    tableContainerRef,
    paneWrapperRef,
    paneMaxHeight,
    paneRows,
    virtualRowCount,
    scrollOffset,
    pagingOffset,
    virtualRows,
    lastRangeIndex,
    totalSize,
    resolveIndex,
    flatRowToVirtualIndex,
    stickyIndex,
    scrollToIndex,
    measureElement,
  } = useTableVirtualizer({
    rowCount: rows.length,
    rowKeys,
    groupedItems,
    rowHeight: dConfig.row,
    headerHeight: dConfig.header,
    isMobile,
    trailingSentinel: hasDesktopInfiniteSentinel,
    initialOffset: restorationEntry?.scrollY,
    retainedItemKey,
  });

  useInfinitePrefetch({
    infiniteScroll: hasOpenContent ? infiniteScroll : undefined,
    isMobile,
    lastRenderedIndex: lastRangeIndex,
    rowCount: virtualRowCount,
    visibleRows: paneRows,
    scrollOffset: pagingOffset,
  });

  // The table owns its horizontal scroll pane, so it is the only honest
  // source for surplus space. Keep the measurement transient: resizing a
  // window must not rewrite a person's saved column widths.
  const [tableContainerWidth, setTableContainerWidth] = useState(0);
  useEffect(() => {
    const ResizeObserverClass = globalThis.ResizeObserver;
    if (isMobile || !ResizeObserverClass) return;
    const pane = tableContainerRef.current;
    if (!pane) return;
    const measure = () => setTableContainerWidth(Math.round(pane.clientWidth));
    measure();
    const observer = new ResizeObserverClass(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [isMobile, tableContainerRef]);

  const renderedWidths = useRenderedColumnWidths(
    table,
    tableContainerRef,
    fitScope,
    !isMobile && hydrated,
  );
  const columnSizesKey = table
    .getVisibleLeafColumns()
    .map((column) => `${column.id}:${column.getSize()}`)
    .join(",");

  // Spreadsheet-style cell selection (desktop only). Maps a flat row index into
  // the virtualizer's index space before scrolling — grouped tables interleave
  // section headers, so the flat index isn't the virtual index.
  const scrollToFlatRow = useCallback(
    (rowIndex: number) => {
      const virtualIndex = flatRowToVirtualIndex(rowIndex);
      if (virtualIndex >= 0) scrollToIndex(virtualIndex, { align: "auto" });
    },
    [flatRowToVirtualIndex, scrollToIndex],
  );

  const { containerProps: cellSelectionContainerProps } = useCellSelection({
    enabled: !isMobile && !isTransitioning,
    rows,
    table,
    scrollToFlatRow,
    onOpenRow: onRowClick,
    unpaintedColumns,
  });

  const styles = {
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
    row: cn(dConfig.rowClass, "table-row-hover border-b border-hairline-soft"),
    sortIcon: "h-3 w-3",
  };

  // Signature of currently-visible columns so memoized rows re-render when the
  // user toggles or reorders columns (row.original alone wouldn't change).
  const columnsKey = table
    .getVisibleLeafColumns()
    .filter((c) => !unpaintedColumns.has(c.id))
    .map((c) => c.id)
    .join(",");
  const desktopLayout = !isMobile && hydrated;
  useScrollEdges(tableContainerRef, desktopLayout, table);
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
  const colSpan =
    table
      .getVisibleLeafColumns()
      .filter((column) => !unpaintedColumns.has(column.id)).length +
    1 +
    (isDebugEnabled ? 1 : 0);
  // Cell renderers may intentionally read ref-backed async state outside the
  // row object. Keep that dependency explicit for memoized render surfaces.
  const rowContentVersion = table.options.meta?.rowContentVersion;

  return {
    scrollToFlatRow,
    cellSelectionContainerProps,
    unpaintedColumns,
    colSpan,
    columnsKey,
    columnSizeVars,
    dConfig,
    hydrated,
    isDebugEnabled,
    isFetchingNextPage,
    isTransitioning,
    isMobile,
    measureElement,
    resolveIndex,
    rows,
    rowContentVersion,
    scrollRestorationId,
    scrollOffset,
    stickyIndex,
    styles,
    tableContainerRef,
    tableContainerWidth,
    paneWrapperRef,
    paneMaxHeight,
    totalSize,
    virtualRows,
  };
}
