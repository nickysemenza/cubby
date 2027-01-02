import { useElementScrollRestoration } from "@tanstack/react-router";
import type { RowData, RowSelectionState } from "@tanstack/react-table";
import type { VirtualItem } from "@tanstack/react-virtual";
import { cn } from "cn";
import {
  Fragment,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";

import type { RTableProps } from "~/entity/table/table";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { TableBody, TableCell, TableRow } from "~/ui/primitives/table";

import { CellEditorRetentionContext } from "./cell-editor-retention";
import { CellFitContext } from "./cell-fit";
import { columnOffsetValue, columnWidthValue } from "./column-layout";
import { RowLinesContext } from "./density";
import {
  INFINITE_SENTINEL_ROWS,
  useTableVirtualizer,
} from "./hooks/use-table-virtualizer";
import { useInfinitePrefetch } from "./infinite-prefetch";
import {
  createRowActivityStore,
  RowActivityStoreContext,
} from "./row-activity";
import { SectionHeader, type SectionColumnTotal } from "./section-header";
import type { CubbyRow as Row } from "./table-features";
import type { useDataTableController } from "./use-data-table-controller";
import type { GroupColumnTotal } from "./use-grouped-list";

// Faint row guides every `rowHeight` px so the virtualized spacer (the gap the
// renderer hasn't filled yet on a fast scroll) reads as empty table rows
// instead of stark white. Uses the table's border token at low alpha; no
// animation. Spacer heights are multiples of rowHeight, so lines align with
// where real rows sit.
function ghostRowsStyle(rowHeight: number): React.CSSProperties {
  const line = "color-mix(in oklch, var(--border) 45%, transparent)";
  return {
    backgroundImage: `repeating-linear-gradient(to bottom, transparent 0, transparent ${rowHeight - 1}px, ${line} ${rowHeight - 1}px, ${line} ${rowHeight}px)`,
  };
}

/** Inclusive painted center-column indices rendered for each desktop row. */
export type CenterColumnWindow = {
  readonly start: number;
  readonly end: number;
};

const HORIZONTAL_OVERSCAN_PX = 280;
const NO_SCROLL_RESTORATION = { getElement: () => null } as const;

export interface VirtualRecordRow<TItem extends RowData> {
  row: Row<TItem>;
  rowIndex: number;
  /** The row's virtualizer key; its editors retain the row by it. */
  virtualKey: string;
  height: string;
  isSelected: boolean;
  centerColumnWindow: CenterColumnWindow | null;
}

export interface VirtualTableBodyHandle {
  scrollToFlatRow: (rowIndex: number) => void;
}

export function VirtualTableBody<TItem extends RowData>({
  ref,
  table,
  controller,
  columnHeadHeight,
  rowDetail,
  renderRecordRow,
  isLoading,
  infiniteScroll,
}: Pick<
  RTableProps<TItem>,
  "table" | "rowDetail" | "isLoading" | "infiniteScroll"
> & {
  renderRecordRow: (entry: VirtualRecordRow<TItem>) => ReactNode;
  ref: Ref<VirtualTableBodyHandle>;
  controller: ReturnType<typeof useDataTableController<TItem>>;
  columnHeadHeight: number;
}) {
  const {
    rows,
    rowKeys,
    groupedItems,
    tableContainerRef,
    dConfig,
    hasDesktopInfiniteSentinel,
    hasOpenContent,
    scrollRestorationId,
    colSpan,
    columnSizeVars,
    isFetchNextPageError,
    isTransitioning,
    tableContainerWidth,
    cellFit,
    paintedColumns,
    unpaintedColumns,
    columnsKey,
  } = controller;
  // Dimming starts 120ms into a transition so a fast sort never flickers;
  // `inert` waits for the same moment so a quick sort or filter never kicks
  // keyboard focus out of the table to <body>. Another query's rows are inert
  // at once.
  const [dimmed, setDimmed] = useState(false);
  useEffect(() => {
    if (!isTransitioning) {
      setDimmed(false);
      return;
    }
    const timer = setTimeout(() => setDimmed(true), 120);
    return () => clearTimeout(timer);
  }, [isTransitioning]);
  const inert = dimmed || table.options.meta?.previousRows === true;
  // The old rows leave their scroll position behind them.
  const replacingRows = isTransitioning && rows.length > 0;
  useLayoutEffect(() => {
    if (!replacingRows) return;
    const pane = tableContainerRef.current;
    return () => {
      if (pane) pane.scrollTop = 0;
    };
  }, [replacingRows, tableContainerRef]);
  const centerLayout = useMemo(() => {
    const painted = (column: { id: string }) =>
      !unpaintedColumns.has(column.id);
    const widthOf = (column: { id: string; getSize: () => number }) => {
      const parsed = Number.parseFloat(
        columnWidthValue(column.id, columnSizeVars),
      );
      return Number.isFinite(parsed) && parsed > 0 ? parsed : column.getSize();
    };
    const startWidth = table
      .getStartVisibleLeafColumns()
      .filter(painted)
      .reduce((sum, column) => sum + widthOf(column), 0);
    const endWidth = table
      .getEndVisibleLeafColumns()
      .filter(painted)
      .reduce((sum, column) => sum + widthOf(column), 0);
    const centerColumns = table.getCenterVisibleLeafColumns().filter(painted);
    const spans: Array<{ left: number; right: number }> = [];
    let x = startWidth;
    for (const column of centerColumns) {
      const width = widthOf(column);
      spans.push({ left: x, right: x + width });
      x += width;
    }
    return { startWidth, endWidth, totalWidth: x + endWidth, spans };
    // oxlint-disable-next-line react/exhaustive-deps -- `columnsKey` and `columnSizeVars` capture visibility, order, pinning and fitted widths.
  }, [columnsKey, columnSizeVars, table, unpaintedColumns]);
  const windowAt = useCallback(
    (scrollLeft: number): CenterColumnWindow | null => {
      // A deterministic desktop estimate also works for SSR and its first client render.
      const width = tableContainerWidth || 1024;
      const { spans, startWidth, endWidth, totalWidth } = centerLayout;
      if (spans.length <= 2 || totalWidth <= width + HORIZONTAL_OVERSCAN_PX)
        return null;
      const left = scrollLeft + startWidth - HORIZONTAL_OVERSCAN_PX;
      const right = scrollLeft + width - endWidth + HORIZONTAL_OVERSCAN_PX;
      const first = spans.findIndex((span) => span.right >= left);
      const last = spans.findLastIndex((span) => span.left <= right);
      const start = first < 0 ? spans.length - 1 : first;
      return start === 0 && last === spans.length - 1
        ? null
        : { start, end: Math.max(start, last) };
    },
    [centerLayout, tableContainerWidth],
  );
  const [centerColumnWindow, setCenterColumnWindow] = useState(() =>
    windowAt(0),
  );

  useEffect(() => {
    const pane = tableContainerRef.current;
    if (!pane) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const next = windowAt(pane.scrollLeft);
      setCenterColumnWindow((current) =>
        current?.start === next?.start && current?.end === next?.end
          ? current
          : next,
      );
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      pane.removeEventListener("scroll", onScroll);
    };
  }, [tableContainerRef, windowAt]);
  const [retainedRow, setRetainedRow] = useState<{ key: string } | null>(null);
  const retainVirtualRow = useCallback((key: string) => {
    const owner = { key };
    setRetainedRow(owner);
    return () => {
      // Cancel/save focuses the trigger and can scroll it into view. Let the
      // virtualizer observe that scroll before releasing its row, or the old
      // range unmounts the newly focused trigger. A newer editor owns its lease.
      requestAnimationFrame(() =>
        setRetainedRow((current) => (current === owner ? null : current)),
      );
    };
  }, []);
  const restorationEntry = useElementScrollRestoration(
    scrollRestorationId ? { id: scrollRestorationId } : NO_SCROLL_RESTORATION,
  );
  const {
    paneHeight,
    paneRows,
    virtualRowCount,
    pagingOffset,
    virtualRows,
    lastVisibleIndex,
    totalSize,
    resolveIndex,
    scrollToFlatRow,
    measureElement,
  } = useTableVirtualizer({
    tableContainerRef,
    rowCount: rows.length,
    rowKeys,
    groupedItems,
    rowHeight: dConfig.row,
    headerHeight: dConfig.sectionHeader,
    trailingSentinel: hasDesktopInfiniteSentinel,
    initialOffset: restorationEntry?.scrollY,
    retainedItemKey: retainedRow?.key,
  });
  useImperativeHandle(ref, () => ({ scrollToFlatRow }), [scrollToFlatRow]);
  useInfinitePrefetch({
    infiniteScroll: hasOpenContent ? infiniteScroll : undefined,
    lastVisibleIndex,
    rowCount: virtualRowCount,
    visibleRows: paneRows,
    scrollOffset: pagingOffset,
    totalSize,
    paneHeight,
  });
  // Inset from the table's start edge, the same sum the sticky offsets use.
  const sectionColumnTotals = (
    totals: readonly GroupColumnTotal[] | undefined,
  ): SectionColumnTotal[] =>
    (totals ?? []).flatMap((total) => {
      const column = paintedColumns.find(
        (column) => column.id === total.columnId,
      );
      if (!column) return [];
      return [
        {
          columnId: total.columnId,
          label: total.label,
          node: total.node,
          numeric: column.columnDef.meta?.numeric ?? false,
          width: columnWidthValue(column.id, columnSizeVars),
          start: columnOffsetValue(
            paintedColumns,
            column.id,
            "start",
            columnSizeVars,
          ),
        },
      ];
    });
  // One active row per table; see row-activity.
  const [rowActivity] = useState(createRowActivityStore);
  const renderTableBody = (rowSelection: RowSelectionState | undefined) => {
    const renderSkeletonRows = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => (
        <TableRow
          key={`${prefix}-${index}`}
          aria-hidden
          className="h-(--table-row-height) hover:bg-transparent"
        >
          {paintedColumns.map((column) => (
            <TableCell
              key={column.id}
              className="h-(--table-row-height) border-b border-hairline-soft px-1 py-0"
            >
              <div
                className={
                  ["identity", "image", "selection"].includes(
                    column.columnDef.meta?.entityColumnRole ?? "",
                  )
                    ? "size-3.5 rounded-xs bg-muted"
                    : "h-2 w-2/3 rounded-xs bg-muted"
                }
              />
            </TableCell>
          ))}
          <TableCell data-spacer />
        </TableRow>
      ));

    // Keep loaded rows usable after a failed refresh; status lives below the table.
    if (isLoading && rows.length === 0)
      return <>{renderSkeletonRows("skeleton", 10)}</>;

    const renderVirtualRow = (virtualRow: VirtualItem) => {
      const item = resolveIndex(virtualRow.index);
      if (item.kind === "sentinel") {
        const statusRow = (
          <TableRow
            key="infinite-sentinel"
            className="border-b border-hairline-soft bg-card hover:bg-card"
            style={{ height: `${dConfig.row}px` }}
          >
            <TableCell colSpan={colSpan} className="p-0">
              <div
                className="sticky left-0 flex h-full items-center justify-center gap-1.5 text-xs text-muted-foreground"
                style={
                  tableContainerWidth
                    ? { width: `${tableContainerWidth}px` }
                    : undefined
                }
              >
                {isFetchNextPageError ? (
                  <>
                    <span>Could not load more rows</span>
                    <button
                      type="button"
                      className="cursor-pointer font-medium text-link underline-offset-2 hover:underline"
                      onClick={() => infiniteScroll?.retryNextPage?.()}
                    >
                      Retry
                    </button>
                  </>
                ) : (
                  <LoadingLine label="Loading more…" />
                )}
              </div>
            </TableCell>
          </TableRow>
        );
        if (isFetchNextPageError) return statusRow;
        return (
          <Fragment key="infinite-sentinel-group">
            {statusRow}
            {renderSkeletonRows(
              "infinite-skeleton",
              INFINITE_SENTINEL_ROWS - 1,
            )}
          </Fragment>
        );
      }
      if (item.kind === "header") {
        return (
          <TableRow
            key={`group-${item.key}`}
            className="border-b-0 hover:bg-transparent"
            style={{ height: `${virtualRow.size}px` }}
          >
            <TableCell
              colSpan={colSpan}
              className="sticky z-[25] h-auto p-0"
              style={{ top: `${columnHeadHeight}px` }}
            >
              <SectionHeader
                bandHeight={dConfig.sectionHeader}
                title={item.title}
                icon={item.icon}
                labelContent={item.labelContent}
                count={item.count}
                depth={item.depth}
                collapsed={item.collapsed}
                onToggle={item.onToggle}
                onFilter={item.onFilter}
                onExclude={item.onExclude}
                excludeReason={item.excludeReason}
                aside={item.aside}
                actions={item.actions}
                columnTotals={sectionColumnTotals(item.columnTotals)}
                labelledTotals={item.columnTotals?.filter(
                  (total) =>
                    !paintedColumns.some(
                      (column) => column.id === total.columnId,
                    ),
                )}
              />
            </TableCell>
          </TableRow>
        );
      }
      if (item.kind === "add" || item.kind === "detail") {
        const add = item.kind === "add";
        const detailRow = add ? undefined : rows[item.rowIndex];
        const key = add
          ? `add-${item.key}`
          : `detail-${item.occurrenceKey ?? detailRow?.id}`;
        return (
          <TableRow
            key={key}
            ref={add ? undefined : measureElement}
            data-index={add ? undefined : virtualRow.index}
            data-group-add-row={add ? "" : undefined}
            className="border-b border-hairline-soft bg-card hover:bg-card"
            style={add ? { height: `${virtualRow.size}px` } : undefined}
          >
            <TableCell colSpan={colSpan} className={add ? "h-full p-0" : "p-0"}>
              {/* Pin full-width content to the pane so it stays readable during horizontal scrolling. */}
              <div
                className={cn("sticky left-0", add && "h-full")}
                style={
                  tableContainerWidth
                    ? { width: `${tableContainerWidth}px` }
                    : undefined
                }
              >
                {add ? item.content : detailRow && rowDetail?.render(detailRow)}
              </div>
            </TableCell>
          </TableRow>
        );
      }
      const row = rows[item.rowIndex]!;
      return renderRecordRow({
        row,
        rowIndex: item.rowIndex,
        virtualKey: String(virtualRow.key),
        height: `${virtualRow.size}px`,
        isSelected: rowSelection?.[row.id] === true,
        centerColumnWindow,
      });
    };

    // Keep every retained row at its natural offset, even when an editor and
    // a sticky header both fall outside the overscan range.
    const bodyRows: ReactNode[] = [];
    let cursor = 0;
    let gapIndex = 0;
    const guides = ghostRowsStyle(dConfig.row);
    const spacer = (key: string, height: number) => (
      <tr key={key} aria-hidden="true">
        <TableCell
          colSpan={colSpan}
          className="border-0 p-0"
          style={{ height, ...guides }}
        />
      </tr>
    );
    for (const virtualRow of virtualRows) {
      const gap = virtualRow.start - cursor;
      if (gap > 0) bodyRows.push(spacer(`gap-${gapIndex++}`, gap));
      bodyRows.push(renderVirtualRow(virtualRow));
      cursor = virtualRow.end;
    }
    if (totalSize > cursor)
      bodyRows.push(spacer("gap-bottom", totalSize - cursor));
    return (
      <CellEditorRetentionContext value={retainVirtualRow}>
        <RowActivityStoreContext value={rowActivity}>
          <RowLinesContext value={dConfig.lines}>
            <CellFitContext value={cellFit}>{bodyRows}</CellFitContext>
          </RowLinesContext>
        </RowActivityStoreContext>
      </CellEditorRetentionContext>
    );
  };

  return (
    <TableBody
      inert={inert || undefined}
      aria-disabled={inert || undefined}
      className={cn(
        "transition-opacity duration-(--brand-motion-fast) ease-cozy",
        // Delayed so a fast sort or filter never flickers.
        isTransitioning && "opacity-55 delay-120",
      )}
    >
      {/* One selection subscription for the body: memoized rows compare
          their `isSelected` snapshot, so a toggle re-renders only its row. */}
      <table.Subscribe source={table.atoms.rowSelection}>
        {(rowSelection) => renderTableBody(rowSelection)}
      </table.Subscribe>
    </TableBody>
  );
}
