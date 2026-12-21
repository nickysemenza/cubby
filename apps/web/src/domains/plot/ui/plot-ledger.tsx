import type {
  PlotBucket,
  PlotGroupBy,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { humanize } from "@cubby/schemas/values/text-case";
import { cn } from "cn";
import {
  type CSSProperties,
  type KeyboardEvent,
  useCallback,
  useMemo,
  useState,
} from "react";

import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CollapseAllIcon } from "~/ui/icons/collapse-all.gen";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { ExpandAllIcon } from "~/ui/icons/expand-all.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- transposed sortable ledger with collapsible headers and keyboard row nav
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

import type { PlotInspectTarget } from "./plot-canvas";
import {
  downloadPlotCsv,
  formatHumanDateRange,
  formatPlotDelta,
  formatPlotValue,
} from "./plot-format";
import { formatSeriesSampleCount } from "./plot-layout";
import {
  buildPlotLedgerTree,
  collectExpandableKeys,
  computeHeatIntensity,
  computeLedgerHeatScales,
  DEFAULT_PLOT_LEDGER_STATE,
  flattenLedgerTree,
  heatCellBackground,
  ledgerCellKey,
  nextLedgerSort,
  orderLedgerBuckets,
  paginateRows,
  prepareFullLedgerCsvData,
  resolveExpandedKeys,
  sortLedgerNodes,
  toggleExpandedKey,
  type FlatLedgerRow,
  type IndexedPlotBucket,
  type LedgerHeatScale,
  type PlotLedgerNode,
  type PlotLedgerSort,
  type PlotLedgerSortColumn,
  type PlotLedgerState,
} from "./plot-ledger-model";
import {
  PlotSeriesRoleBadge,
  seriesDisplayLabel,
  SeriesCompareNote,
  seriesSuggestedText,
} from "./plot-legend";

export { type PlotLedgerSortColumn, type PlotLedgerState };

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_FLIPPED_COLUMN_PAGE_SIZE = 12;

const DIMENSION_LABELS: Partial<Record<PlotGroupBy, string>> = {
  spendingCategory: "Category",
  accountId: "Account",
  beneficiary: "For",
  funder: "Paid by",
};

function dimensionLabel(dim: PlotGroupBy): string {
  return DIMENSION_LABELS[dim] ?? humanize(dim);
}

export interface PlotLedgerProps {
  data: PlotQueryOutput;
  onInspect?: (target: PlotInspectTarget) => void;
  /** Optional controlled state (partial or full) for URL or panel sharing. */
  state?: Partial<PlotLedgerState>;
  /** Initial uncontrolled state overrides. */
  defaultState?: Partial<PlotLedgerState>;
  onStateChange?: (next: PlotLedgerState) => void;
  /** Rows per page before pagination controls appear (default 50). */
  pageSize?: number;
  /** Dimension columns per page in flipped mode to cap DOM size (default 12). */
  columnPageSize?: number;
  /** Optional filename for full unsampled CSV export. */
  csvFilename?: string;
  /** Accessible landmark label for the ledger region. */
  label?: string;
  className?: string;
}

function mergeLedgerState(
  internal: PlotLedgerState,
  controlled?: Partial<PlotLedgerState>,
): PlotLedgerState {
  if (!controlled) return internal;
  return {
    columnPage: controlled.columnPage ?? 0,
    periodOrder: controlled.periodOrder ?? "asc",
    expandedKeys: controlled.expandedKeys ?? internal.expandedKeys,
    sort: controlled.sort !== undefined ? controlled.sort : internal.sort,
    search: controlled.search ?? internal.search,
    flipped: controlled.flipped ?? internal.flipped,
    heat: controlled.heat ?? internal.heat,
    page: controlled.page ?? internal.page,
    selectedKey:
      controlled.selectedKey !== undefined
        ? controlled.selectedKey
        : internal.selectedKey,
  };
}

function cellTooltipText(
  node: Pick<PlotLedgerNode, "label" | "series" | "unit" | "countNoun">,
  bucket: PlotBucket | null,
  bucketIndex: number | null,
  value: number | null,
): string {
  const parts: string[] = [node.label];
  if (bucket) {
    parts.push(bucket.isPartial ? `${bucket.label} (so far)` : bucket.label);
  } else {
    parts.push("Window total");
  }
  parts.push(formatPlotValue(value, node.unit));
  const series = node.series;
  if (series && bucketIndex !== null) {
    const sampleCount = series.meta?.sampleCounts?.[bucketIndex];
    if (sampleCount !== undefined) {
      parts.push(formatSeriesSampleCount(series, sampleCount));
    }
    const quality = series.meta?.quality?.[bucketIndex];
    if (quality && quality !== "observed") {
      parts.push(humanize(quality));
    }
  } else if (series && series.count !== null) {
    parts.push(formatSeriesSampleCount(series, series.count));
  }
  const suggested =
    series && bucketIndex === null && seriesSuggestedText(series);
  if (suggested) parts.push(suggested);
  return parts.join(" · ");
}

function LedgerSuggestedNote({ series }: Pick<PlotLedgerNode, "series">) {
  const text = series && seriesSuggestedText(series);
  return text ? (
    <span className="block text-2xs font-normal text-muted-foreground">
      {text}
    </span>
  ) : null;
}

function SortGlyph({
  active,
  direction,
}: {
  active: boolean;
  direction?: "asc" | "desc";
}) {
  if (!active) {
    return (
      <SortIcon
        aria-hidden="true"
        className="size-3 text-muted-foreground/50"
      />
    );
  }
  return direction === "asc" ? (
    <SortAscendingIcon aria-hidden="true" className="size-3 text-foreground" />
  ) : (
    <SortDescendingIcon aria-hidden="true" className="size-3 text-foreground" />
  );
}

function ariaSortFor(
  sort: PlotLedgerSort | null,
  column: PlotLedgerSortColumn,
): "ascending" | "descending" | "none" {
  if (!sort || sort.column !== column) return "none";
  return sort.direction === "asc" ? "ascending" : "descending";
}

function nodeBreadcrumb(node: PlotLedgerNode): string {
  if (node.path.length > 0) {
    return node.path.map((segment) => segment.label).join(" › ");
  }
  return node.emoji ? `${node.emoji} ${node.label}` : node.label;
}

/**
 * Hierarchical, keyboard-accessible Ledger view over a `PlotQueryOutput`.
 * Renders server-supplied prefix subtotals and grand totals verbatim without
 * ever summing non-additive groups.
 */
export function PlotLedger({
  data,
  onInspect,
  state: controlledState,
  defaultState,
  onStateChange,
  pageSize = DEFAULT_PAGE_SIZE,
  columnPageSize = DEFAULT_FLIPPED_COLUMN_PAGE_SIZE,
  csvFilename,
  label = "Plot ledger",
  className,
}: PlotLedgerProps) {
  const tokens = useChartTokens();
  const [internalState, setInternalState] = useState<PlotLedgerState>(() => ({
    ...DEFAULT_PLOT_LEDGER_STATE,
    ...defaultState,
  }));
  const current = mergeLedgerState(internalState, controlledState);
  const { columnPage = 0, periodOrder = "asc" } = current;
  const updateState = useCallback(
    (patch: Partial<PlotLedgerState>) => {
      const next = { ...current, ...patch };
      setInternalState(next);
      onStateChange?.(next);
    },
    [current, onStateChange],
  );

  const setColumnPage = (page: number) => updateState({ columnPage: page });
  const tree = useMemo(() => buildPlotLedgerTree(data), [data]);

  const sortedRoots = useMemo(
    () => sortLedgerNodes(tree.roots, current.sort, data.buckets),
    [data.buckets, current.sort, tree.roots],
  );

  const allExpandableKeys = useMemo(
    () => collectExpandableKeys(tree.roots),
    [tree.roots],
  );

  const expandedSet = useMemo(
    () => resolveExpandedKeys(current.expandedKeys, allExpandableKeys),
    [current.expandedKeys, allExpandableKeys],
  );

  const visibleRows = useMemo(
    () =>
      flattenLedgerTree(sortedRoots, {
        expandedKeys: expandedSet,
        search: current.search,
      }),
    [current.search, expandedSet, sortedRoots],
  );

  const heatScales = useMemo<
    ReadonlyMap<PlotSeriesOut["unit"], LedgerHeatScale>
  >(
    () => (current.heat ? computeLedgerHeatScales(visibleRows) : new Map()),
    [current.heat, visibleRows],
  );

  const stylesBySeriesId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolvePlotSeriesStyle>>();
    for (const s of data.series) {
      map.set(s.id, resolvePlotSeriesStyle(s, tokens));
    }
    return map;
  }, [data.series, tokens]);

  const orderedBuckets = useMemo(
    () => orderLedgerBuckets(data.buckets, periodOrder),
    [data.buckets, periodOrder],
  );

  const pagedRows = useMemo(
    () => paginateRows(visibleRows, current.page, pageSize),
    [current.page, pageSize, visibleRows],
  );

  const pagedBuckets = useMemo(
    () => paginateRows(orderedBuckets, current.page, pageSize),
    [current.page, orderedBuckets, pageSize],
  );

  const pagedColumns = useMemo(
    () => paginateRows(visibleRows, columnPage, columnPageSize),
    [columnPage, columnPageSize, visibleRows],
  );

  const partialBucket = useMemo(
    () => data.buckets.find((b) => b.isPartial) ?? null,
    [data.buckets],
  );

  const toggleExpand = useCallback(
    (key: string) => {
      updateState({
        expandedKeys: toggleExpandedKey(current.expandedKeys, key),
      });
    },
    [current.expandedKeys, updateState],
  );

  const expandAll = useCallback(() => {
    updateState({ columnPage: 0, expandedKeys: ["*"], page: 0 });
  }, [updateState]);

  const collapseAll = useCallback(() => {
    updateState({ columnPage: 0, expandedKeys: [], page: 0 });
  }, [updateState]);

  const handleSort = useCallback(
    (column: PlotLedgerSortColumn) => {
      updateState({
        columnPage: 0,
        sort: nextLedgerSort(current.sort, column),
        page: 0,
      });
    },
    [current.sort, updateState],
  );

  const handleTogglePeriodOrder = useCallback(() => {
    updateState({
      page: 0,
      periodOrder: periodOrder === "asc" ? "desc" : "asc",
    });
  }, [periodOrder, updateState]);

  const handleExportCsv = useCallback(() => {
    downloadPlotCsv(
      prepareFullLedgerCsvData(data),
      csvFilename ?? `cubby-ledger-${data.dateFrom}-${data.dateTo}.csv`,
    );
  }, [csvFilename, data]);

  const inspectSeries = useCallback(
    (
      rowKey: string,
      series: PlotSeriesOut | null,
      bucketIndex: number | null,
    ) => {
      const bucket =
        bucketIndex !== null ? (data.buckets[bucketIndex] ?? null) : null;
      const cellKey = ledgerCellKey(rowKey, bucket?.key ?? null);
      updateState({ selectedKey: cellKey });
      if (!series || !onInspect) return;
      const value =
        bucketIndex !== null
          ? (series.values[bucketIndex] ?? null)
          : series.total;
      onInspect({
        series,
        bucketIndex,
        bucket,
        value,
        buckets: data.buckets,
      });
    },
    [data.buckets, onInspect, updateState],
  );

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTableRowElement>, row: FlatLedgerRow) => {
      if (event.key === "ArrowRight" && row.hasChildren && !row.isExpanded) {
        event.preventDefault();
        toggleExpand(row.node.key);
      } else if (
        event.key === "ArrowLeft" &&
        row.hasChildren &&
        row.isExpanded
      ) {
        event.preventDefault();
        toggleExpand(row.node.key);
      } else if (
        event.key === "Enter" &&
        event.target === event.currentTarget &&
        row.node.series
      ) {
        event.preventDefault();
        inspectSeries(row.node.key, row.node.series, null);
      }
    },
    [inspectSeries, toggleExpand],
  );

  const identifierHeader =
    tree.dimensions.length > 0
      ? tree.dimensions.map(dimensionLabel).join(" › ")
      : "Series";

  const activePager = current.flipped ? pagedBuckets : pagedRows;
  const allExpanded =
    tree.hasHierarchy &&
    allExpandableKeys.length > 0 &&
    allExpandableKeys.every((key) => expandedSet.has(key));
  const showColumnPager = current.flipped && pagedColumns.pageCount > 1;

  return (
    <section
      aria-label={label}
      className={cn("flex flex-col gap-2.5", className)}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative max-w-xs min-w-[180px] flex-1 basis-[180px]">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            value={current.search}
            onChange={(event) => {
              updateState({
                columnPage: 0,
                search: event.target.value,
                page: 0,
              });
            }}
            placeholder={current.flipped ? "Filter columns…" : "Filter rows…"}
            aria-label="Search ledger rows"
            className="h-7 pr-7 pl-8 text-xs"
          />
          {current.search ? (
            <button
              type="button"
              onClick={() => {
                updateState({ columnPage: 0, search: "", page: 0 });
              }}
              aria-label="Clear search"
              className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <CloseIcon aria-hidden="true" className="size-3" />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {tree.hasHierarchy ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={expandAll}
                disabled={allExpanded}
              >
                <ExpandAllIcon aria-hidden="true" className="size-3" />
                Expand all
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={collapseAll}
                disabled={expandedSet.size === 0}
              >
                <CollapseAllIcon aria-hidden="true" className="size-3" />
                Collapse all
              </Button>
            </>
          ) : null}

          {current.flipped ? (
            <Button
              type="button"
              variant={
                current.sort?.column === "label" ? "secondary" : "outline"
              }
              size="xs"
              onClick={() => handleSort("label")}
              aria-label="Sort columns by name"
            >
              <span>Name</span>
              <SortGlyph
                active={current.sort?.column === "label"}
                direction={current.sort?.direction}
              />
            </Button>
          ) : null}

          <Button
            type="button"
            variant={current.flipped ? "secondary" : "outline"}
            size="xs"
            aria-pressed={current.flipped}
            onClick={() => {
              updateState({
                columnPage: 0,
                flipped: !current.flipped,
                page: 0,
              });
            }}
          >
            Flip axes
          </Button>

          <Button
            type="button"
            variant={current.heat ? "secondary" : "outline"}
            size="xs"
            aria-pressed={current.heat}
            onClick={() => updateState({ heat: !current.heat })}
          >
            Heat
          </Button>

          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={data.series.length === 0}
            onClick={handleExportCsv}
            title="Download full unsampled ledger CSV"
          >
            <DownloadIcon aria-hidden="true" className="size-3" />
            Export CSV
          </Button>
        </div>

        <div className="ml-auto flex items-center gap-2 text-2xs text-muted-foreground tabular-nums">
          <span>{formatHumanDateRange(data.dateFrom, data.dateTo)}</span>
          <span aria-hidden="true">·</span>
          {current.flipped ? (
            <span>
              {formatCount(data.buckets.length)}{" "}
              {data.buckets.length === 1 ? "period" : "periods"} ·{" "}
              {formatCount(visibleRows.length)}{" "}
              {visibleRows.length === 1 ? "column" : "columns"}
            </span>
          ) : (
            <span>
              {formatCount(visibleRows.length)}{" "}
              {visibleRows.length === 1 ? "row" : "rows"}
            </span>
          )}
        </div>
      </div>

      {/* Table */}
      {data.series.length === 0 ? (
        <div className="rounded-well border border-hairline bg-card px-4 py-8 text-center text-xs text-muted-foreground">
          No data in this window.
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-well border border-hairline bg-card px-4 py-8 text-center text-xs text-muted-foreground">
          <span>
            No {current.flipped ? "columns" : "rows"} match “{current.search}”.
          </span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              updateState({ columnPage: 0, search: "", page: 0 });
            }}
          >
            Clear search
          </Button>
        </div>
      ) : current.flipped ? (
        <FlippedLedgerTable
          columns={pagedColumns.items}
          pagedBuckets={pagedBuckets.items}
          grandTotal={
            tree.grandTotals.length === 1 ? (tree.grandTotals[0] ?? null) : null
          }
          hasCompare={tree.hasCompare}
          sort={current.sort}
          periodOrder={periodOrder}
          onSort={handleSort}
          onTogglePeriodOrder={handleTogglePeriodOrder}
          onToggleExpand={toggleExpand}
          stylesBySeriesId={stylesBySeriesId}
          heat={current.heat}
          heatScales={heatScales}
          selectedKey={current.selectedKey}
          canInspect={Boolean(onInspect)}
          onInspectCell={inspectSeries}
        />
      ) : (
        <StandardLedgerTable
          data={data}
          rows={pagedRows.items}
          grandTotals={tree.grandTotals}
          identifierHeader={identifierHeader}
          hasCompare={tree.hasCompare}
          sort={current.sort}
          onSort={handleSort}
          onToggleExpand={toggleExpand}
          onRowKeyDown={handleRowKeyDown}
          stylesBySeriesId={stylesBySeriesId}
          heat={current.heat}
          heatScales={heatScales}
          selectedKey={current.selectedKey}
          canInspect={Boolean(onInspect)}
          onInspectCell={inspectSeries}
        />
      )}

      {/* Footer: pagination + partial period note */}
      {activePager.pageCount > 1 || showColumnPager || partialBucket ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
          <div>
            {partialBucket ? (
              <span>
                * {partialBucket.label} so far (through{" "}
                {formatCalendarDay(data.dateTo, "monthDay")})
              </span>
            ) : null}
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-3">
            {showColumnPager ? (
              <nav
                aria-label="Column pagination"
                className="flex items-center gap-2 tabular-nums"
              >
                <span>
                  Columns {formatCount(pagedColumns.startIndex + 1)}–
                  {formatCount(pagedColumns.endIndex)} of{" "}
                  {formatCount(pagedColumns.totalRows)}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    setColumnPage(Math.max(0, pagedColumns.page - 1))
                  }
                  disabled={pagedColumns.page <= 0}
                  aria-label="Previous column page"
                >
                  <ChevronLeftIcon aria-hidden="true" className="size-3" />
                  Prev cols
                </Button>
                <span>
                  {pagedColumns.page + 1} / {pagedColumns.pageCount}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    setColumnPage(
                      Math.min(
                        pagedColumns.pageCount - 1,
                        pagedColumns.page + 1,
                      ),
                    )
                  }
                  disabled={pagedColumns.page >= pagedColumns.pageCount - 1}
                  aria-label="Next column page"
                >
                  Next cols
                  <ChevronRightIcon aria-hidden="true" className="size-3" />
                </Button>
              </nav>
            ) : null}

            {activePager.pageCount > 1 ? (
              <nav
                aria-label="Ledger pagination"
                className="flex items-center gap-2 tabular-nums"
              >
                <span>
                  Showing {formatCount(activePager.startIndex + 1)}–
                  {formatCount(activePager.endIndex)} of{" "}
                  {formatCount(activePager.totalRows)}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    updateState({ page: Math.max(0, activePager.page - 1) })
                  }
                  disabled={activePager.page <= 0}
                  aria-label="Previous page"
                >
                  <ChevronLeftIcon aria-hidden="true" className="size-3" />
                  Prev
                </Button>
                <span>
                  {activePager.page + 1} / {activePager.pageCount}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    updateState({
                      page: Math.min(
                        activePager.pageCount - 1,
                        activePager.page + 1,
                      ),
                    })
                  }
                  disabled={activePager.page >= activePager.pageCount - 1}
                  aria-label="Next page"
                >
                  Next
                  <ChevronRightIcon aria-hidden="true" className="size-3" />
                </Button>
              </nav>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function StandardLedgerTable({
  data,
  rows,
  grandTotals,
  identifierHeader,
  hasCompare,
  sort,
  onSort,
  onToggleExpand,
  onRowKeyDown,
  stylesBySeriesId,
  heat,
  heatScales,
  selectedKey,
  canInspect,
  onInspectCell,
}: {
  data: PlotQueryOutput;
  rows: readonly FlatLedgerRow[];
  grandTotals: readonly PlotSeriesOut[];
  identifierHeader: string;
  hasCompare: boolean;
  sort: PlotLedgerSort | null;
  onSort: (column: PlotLedgerSortColumn) => void;
  onToggleExpand: (key: string) => void;
  onRowKeyDown: (
    event: KeyboardEvent<HTMLTableRowElement>,
    row: FlatLedgerRow,
  ) => void;
  stylesBySeriesId: ReadonlyMap<
    string,
    ReturnType<typeof resolvePlotSeriesStyle>
  >;
  heat: boolean;
  heatScales: ReadonlyMap<PlotSeriesOut["unit"], LedgerHeatScale>;
  selectedKey: string | null;
  canInspect: boolean;
  onInspectCell: (
    rowKey: string,
    series: PlotSeriesOut | null,
    bucketIndex: number | null,
  ) => void;
}) {
  return (
    <div className="max-h-[520px] overflow-auto rounded-well border border-hairline bg-card">
      <Table>
        <TableHeader className="sticky top-0 z-20 bg-card">
          <TableRow className="hover:bg-transparent">
            <TableHead
              aria-sort={ariaSortFor(sort, "label")}
              className="sticky top-0 left-0 z-30 min-w-[200px] border-r border-hairline bg-card"
            >
              <button
                type="button"
                onClick={() => onSort("label")}
                className="inline-flex items-center gap-1 text-left font-medium hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span>{identifierHeader}</span>
                <SortGlyph
                  active={sort?.column === "label"}
                  direction={sort?.direction}
                />
              </button>
            </TableHead>

            {data.buckets.map((bucket) => {
              const colKey: PlotLedgerSortColumn = `bucket:${bucket.key}`;
              return (
                <TableHead
                  key={bucket.key}
                  aria-sort={ariaSortFor(sort, colKey)}
                  className="bg-card text-right"
                >
                  <button
                    type="button"
                    onClick={() => onSort(colKey)}
                    title={
                      bucket.isPartial
                        ? `${bucket.label} (so far)`
                        : `${bucket.start} – ${bucket.end}`
                    }
                    className="inline-flex items-center justify-end gap-1 font-mono font-medium hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span>
                      {bucket.label}
                      {bucket.isPartial ? " *" : ""}
                    </span>
                    <SortGlyph
                      active={sort?.column === colKey}
                      direction={sort?.direction}
                    />
                  </button>
                </TableHead>
              );
            })}

            <TableHead
              aria-sort={ariaSortFor(sort, "total")}
              className="border-l border-hairline bg-card text-right"
            >
              <button
                type="button"
                onClick={() => onSort("total")}
                className="inline-flex items-center justify-end gap-1 font-medium hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span>Total</span>
                <SortGlyph
                  active={sort?.column === "total"}
                  direction={sort?.direction}
                />
              </button>
            </TableHead>

            {hasCompare ? (
              <TableHead className="bg-card text-right">Change</TableHead>
            ) : null}
          </TableRow>
        </TableHeader>

        <TableBody>
          {rows.map((row) => {
            const { node } = row;
            const style = node.series
              ? stylesBySeriesId.get(node.series.id)
              : undefined;
            const rowSelected = selectedKey === ledgerCellKey(node.key, null);
            const isDrillable = canInspect && node.series !== null;
            const scale = heat ? heatScales.get(node.unit) : undefined;
            const delta = hasCompare
              ? formatPlotDelta(node.total, node.compareTotal, node.unit)
              : null;

            return (
              <TableRow
                key={node.key}
                tabIndex={0}
                data-state={rowSelected ? "selected" : undefined}
                onKeyDown={(event) => onRowKeyDown(event, row)}
                className={cn(
                  row.hasChildren && "font-medium",
                  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                )}
              >
                {/* Sticky identifier cell */}
                <TableCell
                  className={cn(
                    "sticky left-0 z-10 max-w-[280px] border-r border-hairline bg-card group-hover/row:bg-muted/60",
                    rowSelected && "bg-[var(--row-selected)]",
                  )}
                >
                  <div
                    className="flex min-w-0 items-center gap-1.5"
                    style={{ paddingLeft: `${row.depth * 16}px` }}
                  >
                    {row.hasChildren ? (
                      <button
                        type="button"
                        aria-expanded={row.isExpanded}
                        aria-label={`${row.isExpanded ? "Collapse" : "Expand"} ${node.label}`}
                        onClick={() => onToggleExpand(node.key)}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-xs text-muted-foreground hover:bg-fill-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {row.isExpanded ? (
                          <ChevronDownIcon
                            aria-hidden="true"
                            className="size-3.5"
                          />
                        ) : (
                          <ChevronRightIcon
                            aria-hidden="true"
                            className="size-3.5"
                          />
                        )}
                      </button>
                    ) : (
                      <span
                        aria-hidden="true"
                        className="inline-block size-5 shrink-0"
                      />
                    )}

                    {style ? (
                      <ChartSwatch
                        color={style.color}
                        pattern={style.pattern ?? undefined}
                      />
                    ) : null}

                    {isDrillable ? (
                      <button
                        type="button"
                        onClick={() =>
                          onInspectCell(node.key, node.series, null)
                        }
                        title={cellTooltipText(node, null, null, node.total)}
                        className="min-w-0 truncate text-left text-foreground hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {node.emoji
                          ? `${node.emoji} ${node.label}`
                          : node.label}
                      </button>
                    ) : (
                      <span className="min-w-0 truncate text-foreground">
                        {node.emoji
                          ? `${node.emoji} ${node.label}`
                          : node.label}
                      </span>
                    )}

                    {node.role === "other" || node.role === "unresolved" ? (
                      <PlotSeriesRoleBadge series={{ role: node.role }} />
                    ) : null}
                  </div>
                  <LedgerSuggestedNote series={node.series} />
                </TableCell>

                {/* Period cells */}
                {data.buckets.map((bucket, bi) => {
                  const val = node.values[bi] ?? null;
                  const cellSelected =
                    selectedKey === ledgerCellKey(node.key, bucket.key);
                  const bg = heat
                    ? heatCellBackground(computeHeatIntensity(val, scale))
                    : undefined;
                  const cellStyle: CSSProperties | undefined = bg
                    ? { backgroundColor: bg }
                    : undefined;
                  const formatted = formatPlotValue(val, node.unit);
                  const title = cellTooltipText(node, bucket, bi, val);

                  return (
                    <TableCell
                      key={bucket.key}
                      style={cellStyle}
                      data-state={cellSelected ? "selected" : undefined}
                      className={cn(
                        "text-right font-mono text-xs tabular-nums",
                        val === null && "text-muted-foreground/60",
                        cellSelected && "ring-1 ring-ring ring-inset",
                      )}
                    >
                      {isDrillable ? (
                        <button
                          type="button"
                          onClick={() =>
                            onInspectCell(node.key, node.series, bi)
                          }
                          title={title}
                          aria-label={`${node.label}, ${bucket.label}: ${formatted}`}
                          className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          {formatted}
                        </button>
                      ) : (
                        <span title={title}>{formatted}</span>
                      )}
                    </TableCell>
                  );
                })}

                {/* Total cell */}
                <TableCell
                  className={cn(
                    "border-l border-hairline text-right font-mono text-xs font-medium text-foreground-strong tabular-nums",
                    node.total === null && "text-muted-foreground/60",
                  )}
                >
                  {isDrillable ? (
                    <button
                      type="button"
                      onClick={() => onInspectCell(node.key, node.series, null)}
                      title={cellTooltipText(node, null, null, node.total)}
                      aria-label={`${node.label}, Total: ${formatPlotValue(node.total, node.unit)}`}
                      className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {formatPlotValue(node.total, node.unit)}
                    </button>
                  ) : (
                    <span title={cellTooltipText(node, null, null, node.total)}>
                      {formatPlotValue(node.total, node.unit)}
                    </span>
                  )}
                </TableCell>

                {hasCompare ? (
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {delta ? (
                      <span
                        title={
                          node.compareTotal !== null
                            ? `Prior: ${formatPlotValue(node.compareTotal, node.unit)}`
                            : undefined
                        }
                        className={cn(
                          delta.direction === "up" && "text-foreground",
                          delta.direction === "down" && "text-foreground",
                          delta.direction === "flat" && "text-muted-foreground",
                        )}
                      >
                        {delta.pctText ?? delta.text}
                        {node.series && (
                          <SeriesCompareNote series={[node.series]} />
                        )}
                      </span>
                    ) : (
                      <span className="text-muted-foreground/60">—</span>
                    )}
                  </TableCell>
                ) : null}
              </TableRow>
            );
          })}
        </TableBody>

        {grandTotals.length > 0 ? (
          <TableFooter className="sticky bottom-0 z-10 bg-card">
            {grandTotals.map((totalSeries) => {
              const delta = hasCompare
                ? formatPlotDelta(
                    totalSeries.total,
                    totalSeries.compareTotal,
                    totalSeries.unit,
                  )
                : null;
              const grandKey = `grand:${totalSeries.id}`;
              return (
                <TableRow
                  key={totalSeries.id}
                  className="bg-well/60 font-medium hover:bg-well"
                >
                  <TableCell className="sticky left-0 z-20 border-r border-hairline bg-card font-medium text-foreground-strong">
                    {canInspect ? (
                      <button
                        type="button"
                        onClick={() =>
                          onInspectCell(grandKey, totalSeries, null)
                        }
                        className="text-left hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        Total
                      </button>
                    ) : (
                      "Total"
                    )}
                  </TableCell>
                  {data.buckets.map((bucket, bi) => {
                    const val = totalSeries.values[bi] ?? null;
                    const formatted = formatPlotValue(val, totalSeries.unit);
                    return (
                      <TableCell
                        key={bucket.key}
                        className="text-right font-mono text-xs font-medium text-foreground-strong tabular-nums"
                      >
                        {canInspect ? (
                          <button
                            type="button"
                            onClick={() =>
                              onInspectCell(grandKey, totalSeries, bi)
                            }
                            aria-label={`Total, ${bucket.label}: ${formatted}`}
                            className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          >
                            {formatted}
                          </button>
                        ) : (
                          formatted
                        )}
                      </TableCell>
                    );
                  })}
                  <TableCell className="border-l border-hairline text-right font-mono text-xs font-semibold text-foreground-strong tabular-nums">
                    {canInspect ? (
                      <button
                        type="button"
                        onClick={() =>
                          onInspectCell(grandKey, totalSeries, null)
                        }
                        aria-label={`Grand total: ${formatPlotValue(totalSeries.total, totalSeries.unit)}`}
                        className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {formatPlotValue(totalSeries.total, totalSeries.unit)}
                      </button>
                    ) : (
                      formatPlotValue(totalSeries.total, totalSeries.unit)
                    )}
                  </TableCell>
                  {hasCompare ? (
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {delta ? (delta.pctText ?? delta.text) : "—"}
                      {delta && <SeriesCompareNote series={[totalSeries]} />}
                    </TableCell>
                  ) : null}
                </TableRow>
              );
            })}
          </TableFooter>
        ) : null}
      </Table>
    </div>
  );
}

function FlippedLedgerTable({
  columns,
  pagedBuckets,
  grandTotal,
  hasCompare,
  sort,
  periodOrder,
  onSort,
  onTogglePeriodOrder,
  onToggleExpand,
  stylesBySeriesId,
  heat,
  heatScales,
  selectedKey,
  canInspect,
  onInspectCell,
}: {
  columns: readonly FlatLedgerRow[];
  pagedBuckets: readonly IndexedPlotBucket[];
  grandTotal: PlotSeriesOut | null;
  hasCompare: boolean;
  sort: PlotLedgerSort | null;
  periodOrder: "asc" | "desc";
  onSort: (column: PlotLedgerSortColumn) => void;
  onTogglePeriodOrder: () => void;
  onToggleExpand: (key: string) => void;
  stylesBySeriesId: ReadonlyMap<
    string,
    ReturnType<typeof resolvePlotSeriesStyle>
  >;
  heat: boolean;
  heatScales: ReadonlyMap<PlotSeriesOut["unit"], LedgerHeatScale>;
  selectedKey: string | null;
  canInspect: boolean;
  onInspectCell: (
    rowKey: string,
    series: PlotSeriesOut | null,
    bucketIndex: number | null,
  ) => void;
}) {
  const handleColumnHeaderKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTableCellElement>, row: FlatLedgerRow) => {
      if (
        (event.key === "ArrowRight" || event.key === "ArrowDown") &&
        row.hasChildren &&
        !row.isExpanded
      ) {
        event.preventDefault();
        onToggleExpand(row.node.key);
      } else if (
        (event.key === "ArrowLeft" || event.key === "ArrowUp") &&
        row.hasChildren &&
        row.isExpanded
      ) {
        event.preventDefault();
        onToggleExpand(row.node.key);
      } else if (
        event.key === "Enter" &&
        event.target === event.currentTarget &&
        row.node.series
      ) {
        event.preventDefault();
        onInspectCell(row.node.key, row.node.series, null);
      }
    },
    [onInspectCell, onToggleExpand],
  );

  const grandDelta =
    hasCompare && grandTotal
      ? formatPlotDelta(
          grandTotal.total,
          grandTotal.compareTotal,
          grandTotal.unit,
        )
      : null;

  return (
    <div className="max-h-[520px] overflow-auto rounded-well border border-hairline bg-card">
      <Table>
        <TableHeader className="sticky top-0 z-20 bg-card">
          <TableRow className="hover:bg-transparent">
            <TableHead
              aria-sort={periodOrder === "asc" ? "ascending" : "descending"}
              className="sticky top-0 left-0 z-30 min-w-[140px] border-r border-hairline bg-card"
            >
              <button
                type="button"
                onClick={onTogglePeriodOrder}
                className="inline-flex items-center gap-1 text-left font-medium hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span>Period</span>
                <SortGlyph active direction={periodOrder} />
              </button>
            </TableHead>
            {columns.map((row) => {
              const { node } = row;
              const style = node.series
                ? stylesBySeriesId.get(node.series.id)
                : undefined;
              const breadcrumb = nodeBreadcrumb(node);
              const expandLabel =
                node.path.length > 1 ? breadcrumb : node.label;
              const colSelected = selectedKey === ledgerCellKey(node.key, null);
              const isDrillable = canInspect && node.series !== null;

              return (
                <TableHead
                  key={node.key}
                  tabIndex={0}
                  data-depth={row.depth}
                  data-state={colSelected ? "selected" : undefined}
                  onKeyDown={(event) => handleColumnHeaderKeyDown(event, row)}
                  className={cn(
                    "bg-card text-right focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                    row.hasChildren && "font-medium text-foreground",
                    colSelected && "bg-[var(--row-selected)]",
                  )}
                  title={breadcrumb}
                >
                  <span className="inline-flex items-center justify-end gap-1">
                    {row.hasChildren ? (
                      <button
                        type="button"
                        aria-expanded={row.isExpanded}
                        aria-label={`${row.isExpanded ? "Collapse" : "Expand"} ${expandLabel}`}
                        onClick={() => onToggleExpand(node.key)}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-xs text-muted-foreground hover:bg-fill-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {row.isExpanded ? (
                          <ChevronDownIcon
                            aria-hidden="true"
                            className="size-3.5"
                          />
                        ) : (
                          <ChevronRightIcon
                            aria-hidden="true"
                            className="size-3.5"
                          />
                        )}
                      </button>
                    ) : null}

                    {style ? (
                      <ChartSwatch
                        color={style.color}
                        pattern={style.pattern ?? undefined}
                      />
                    ) : null}

                    {isDrillable ? (
                      <button
                        type="button"
                        onClick={() =>
                          onInspectCell(node.key, node.series, null)
                        }
                        title={cellTooltipText(node, null, null, node.total)}
                        className="max-w-[180px] truncate text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {breadcrumb}
                      </button>
                    ) : (
                      <span className="max-w-[180px] truncate">
                        {breadcrumb}
                      </span>
                    )}

                    {node.role === "other" || node.role === "unresolved" ? (
                      <PlotSeriesRoleBadge series={{ role: node.role }} />
                    ) : null}
                  </span>
                  <LedgerSuggestedNote series={node.series} />
                </TableHead>
              );
            })}
            {grandTotal ? (
              <TableHead className="border-l border-hairline bg-card text-right">
                Total
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>

        <TableBody>
          {pagedBuckets.map(({ bucket, index: bi }) => {
            const colKey: PlotLedgerSortColumn = `bucket:${bucket.key}`;
            return (
              <TableRow key={bucket.key}>
                <TableHead
                  scope="row"
                  aria-sort={ariaSortFor(sort, colKey)}
                  className="sticky left-0 z-10 h-(--table-row-height) border-r border-hairline bg-card py-0.5 font-mono text-xs font-normal whitespace-nowrap text-foreground group-hover/row:bg-muted/60"
                >
                  <button
                    type="button"
                    onClick={() => onSort(colKey)}
                    aria-label={`Sort columns by ${bucket.label}`}
                    title={
                      bucket.isPartial
                        ? `${bucket.label} (so far)`
                        : `${bucket.start} – ${bucket.end}`
                    }
                    className="inline-flex items-center gap-1 font-mono hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span>
                      {bucket.label}
                      {bucket.isPartial ? " *" : ""}
                    </span>
                    <SortGlyph
                      active={sort?.column === colKey}
                      direction={sort?.direction}
                    />
                  </button>
                </TableHead>

                {columns.map(({ node }) => {
                  const val = node.values[bi] ?? null;
                  const scale = heat ? heatScales.get(node.unit) : undefined;
                  const bg = heat
                    ? heatCellBackground(computeHeatIntensity(val, scale))
                    : undefined;
                  const cellSelected =
                    selectedKey === ledgerCellKey(node.key, bucket.key);
                  const isDrillable = canInspect && node.series !== null;
                  const formatted = formatPlotValue(val, node.unit);
                  const title = cellTooltipText(node, bucket, bi, val);
                  const breadcrumb = nodeBreadcrumb(node);

                  return (
                    <TableCell
                      key={node.key}
                      style={bg ? { backgroundColor: bg } : undefined}
                      data-state={cellSelected ? "selected" : undefined}
                      className={cn(
                        "text-right font-mono text-xs tabular-nums",
                        val === null && "text-muted-foreground/60",
                        cellSelected && "ring-1 ring-ring ring-inset",
                      )}
                    >
                      {isDrillable ? (
                        <button
                          type="button"
                          onClick={() =>
                            onInspectCell(node.key, node.series, bi)
                          }
                          title={title}
                          aria-label={`${breadcrumb}, ${bucket.label}: ${formatted}`}
                          className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          {formatted}
                        </button>
                      ) : (
                        <span title={title}>{formatted}</span>
                      )}
                    </TableCell>
                  );
                })}

                {grandTotal ? (
                  <TableCell className="border-l border-hairline text-right font-mono text-xs font-medium text-foreground-strong tabular-nums">
                    {canInspect ? (
                      <button
                        type="button"
                        onClick={() =>
                          onInspectCell(
                            `grand:${grandTotal.id}`,
                            grandTotal,
                            bi,
                          )
                        }
                        aria-label={`Total, ${bucket.label}: ${formatPlotValue(grandTotal.values[bi], grandTotal.unit)}`}
                        className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {formatPlotValue(
                          grandTotal.values[bi],
                          grandTotal.unit,
                        )}
                      </button>
                    ) : (
                      formatPlotValue(grandTotal.values[bi], grandTotal.unit)
                    )}
                  </TableCell>
                ) : null}
              </TableRow>
            );
          })}
        </TableBody>

        <TableFooter className="sticky bottom-0 z-10 bg-card">
          <TableRow className="bg-well/60 font-medium hover:bg-well">
            <TableHead
              scope="row"
              aria-sort={ariaSortFor(sort, "total")}
              className="sticky left-0 z-20 h-(--table-row-height) border-r border-hairline bg-card py-0.5 font-medium text-foreground-strong"
            >
              <button
                type="button"
                onClick={() => onSort("total")}
                aria-label="Sort columns by Total"
                className="inline-flex items-center gap-1 text-left font-medium hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span>Total</span>
                <SortGlyph
                  active={sort?.column === "total"}
                  direction={sort?.direction}
                />
              </button>
            </TableHead>
            {columns.map(({ node }) => {
              const isDrillable = canInspect && node.series !== null;
              const formatted = formatPlotValue(node.total, node.unit);
              const colSelected = selectedKey === ledgerCellKey(node.key, null);
              return (
                <TableCell
                  key={node.key}
                  data-state={colSelected ? "selected" : undefined}
                  className={cn(
                    "text-right font-mono text-xs font-medium text-foreground-strong tabular-nums",
                    node.total === null && "text-muted-foreground/60",
                    colSelected && "ring-1 ring-ring ring-inset",
                  )}
                >
                  {isDrillable ? (
                    <button
                      type="button"
                      onClick={() => onInspectCell(node.key, node.series, null)}
                      aria-label={`${seriesDisplayLabel({ emoji: node.emoji, label: nodeBreadcrumb(node) })}, Total: ${formatted}`}
                      className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {formatted}
                    </button>
                  ) : (
                    formatted
                  )}
                </TableCell>
              );
            })}
            {grandTotal ? (
              <TableCell className="border-l border-hairline text-right font-mono text-xs font-semibold text-foreground-strong tabular-nums">
                {canInspect ? (
                  <button
                    type="button"
                    onClick={() =>
                      onInspectCell(`grand:${grandTotal.id}`, grandTotal, null)
                    }
                    aria-label={`Grand total: ${formatPlotValue(grandTotal.total, grandTotal.unit)}`}
                    className="inline-block w-full cursor-pointer text-right hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {formatPlotValue(grandTotal.total, grandTotal.unit)}
                  </button>
                ) : (
                  formatPlotValue(grandTotal.total, grandTotal.unit)
                )}
              </TableCell>
            ) : null}
          </TableRow>

          {hasCompare ? (
            <TableRow className="bg-well/40 hover:bg-well">
              <TableHead
                scope="row"
                className="sticky left-0 z-20 h-(--table-row-height) border-r border-hairline bg-card py-0.5 text-xs font-medium text-muted-foreground"
              >
                Change
              </TableHead>
              {columns.map(({ node }) => {
                const delta = formatPlotDelta(
                  node.total,
                  node.compareTotal,
                  node.unit,
                );
                return (
                  <TableCell
                    key={node.key}
                    className="text-right font-mono text-xs tabular-nums"
                  >
                    {delta ? (
                      <span
                        title={
                          node.compareTotal !== null
                            ? `Prior: ${formatPlotValue(node.compareTotal, node.unit)}`
                            : undefined
                        }
                        className={cn(
                          delta.direction === "up" && "text-foreground",
                          delta.direction === "down" && "text-foreground",
                          delta.direction === "flat" && "text-muted-foreground",
                        )}
                      >
                        {delta.pctText ?? delta.text}
                        {node.series && (
                          <SeriesCompareNote series={[node.series]} />
                        )}
                      </span>
                    ) : (
                      <span className="text-muted-foreground/60">—</span>
                    )}
                  </TableCell>
                );
              })}
              {grandTotal ? (
                <TableCell className="border-l border-hairline text-right font-mono text-xs tabular-nums">
                  {grandDelta ? (grandDelta.pctText ?? grandDelta.text) : "—"}
                  {grandDelta && grandTotal && (
                    <SeriesCompareNote series={[grandTotal]} />
                  )}
                </TableCell>
              ) : null}
            </TableRow>
          ) : null}
        </TableFooter>
      </Table>
    </div>
  );
}
