import { cn } from "cn";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { copyTextWithToast } from "~/lib/clipboard";
import {
  type CrossTabColumn,
  groupColumnRuns,
} from "~/ui/data-ink/group-columns";
import { HEAT_CLASSES, type HeatBucket } from "~/ui/data-ink/heat-scale";
import {
  bodyRule,
  cellMono,
  cellMonoDense,
  EMPTY_MARK,
  emptyCell,
  footRule,
  headRule,
  stickyRowHeaderCard,
  stickyRowHeaderPage,
} from "~/ui/data-ink/matrix-chrome";
import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface";
import { TreeNodeCell } from "~/ui/data-ink/table/tree-node-cell";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Button } from "~/ui/primitives/button";
import { SortGlyph } from "~/ui/primitives/sortable-head";
import { Table } from "~/ui/primitives/table";

import {
  buildMatrixTsv,
  formatSharePercent,
  type MatrixColumnSort,
  type MatrixValueMode,
  sortFlattenedMatrixRows,
} from "./matrix-export";
import type { FlattenedMatrixRow } from "./matrix-tree";

type RelationalMatrixCellTone =
  | "default"
  | "positive"
  | "warning"
  | "destructive"
  | "info"
  | "muted";

type RelationalMatrixCellMarker = "override" | "unclassified";

type RelationalMatrixHeaderLayout = "auto" | "angled" | "horizontal";

const CELL_TONE_CLASSES: Record<RelationalMatrixCellTone, string> = {
  default: "",
  positive: "bg-positive-surface text-positive font-medium",
  warning: "bg-warning-surface text-warning-ink font-medium",
  destructive: "bg-destructive-surface text-destructive font-medium",
  info: "bg-info-surface text-info font-medium",
  muted: "bg-fill-1 text-muted-foreground",
};

const ANGLED_COLUMN_THRESHOLD = 6;
const ANGLED_COL_WIDTH_REM = 2.375;
const LEADING_COL_WIDTH_REM = 4.25;

export interface CrossTabFooterRow {
  key: string;
  label: ReactNode;
  labelTitle?: string;
  cell: (columnKey: string, index: number) => ReactNode;
  pinnedCell?: (pinnedKey: string) => ReactNode;
  /** Exact TSV value for a body total rendered in compact form. */
  exportCell?: (columnKey: string, index: number) => string | undefined;
  /** Exact TSV value for a leading or trailing pinned total. */
  exportPinnedCell?: (pinnedKey: string) => string | undefined;
  /** Applied to this row's body *and* pinned cells (a totals row is one tone). */
  cellClassName?: string;
  /** The first footer row carries the closing rule; extras render plain. */
  emphasis?: "rule" | "plain";
}

export interface RelationalMatrixColumn<C> extends CrossTabColumn<C> {
  title?: string;
  /** Plain-text label used in sort chips, TSV export, and aria labels. */
  exportLabel?: string;
  /** Optional className applied to this column's header cell. */
  headerClassName?: string;
}

export interface RelationalMatrixLeadingColumn<R> {
  key: string;
  header: ReactNode;
  align?: "left" | "right";
  cell: (row: FlattenedMatrixRow<R>) => ReactNode;
  exportValue?: (row: FlattenedMatrixRow<R>) => string;
  headerClassName?: string;
  cellClassName?: string;
  /** Optional CSS width override (e.g. `"6rem"`). */
  width?: string;
}

export interface RelationalMatrixTrailingColumn<
  R,
> extends RelationalMatrixLeadingColumn<R> {
  /** Optional Tailwind right-offset (e.g. `"right-0"`, `"right-32"`) to pin right. */
  stickyRight?: string;
}

export interface RelationalMatrixCell {
  content: ReactNode;
  /** Raw numeric magnitude enabling `% Row`, `% Col`, and column sorting. */
  numericValue?: number | null;
  /** Optional plain-text cell value for TSV copy (falls back to `content` when string). */
  exportText?: string;
  tone?: RelationalMatrixCellTone;
  /** Non-color corner indicator so override/unclassified cells never rely on color alone. */
  marker?: RelationalMatrixCellMarker;
  heatBucket?: HeatBucket;
  className?: string;
  style?: CSSProperties;
  title?: string;
  ariaLabel?: string;
}

export interface RelationalMatrixSelection {
  rowId: string | null;
  columnKey: string | null;
}

interface RelationalMatrixProps<R, C> {
  cornerLabel: ReactNode;
  rows: readonly FlattenedMatrixRow<R>[];
  columns: readonly RelationalMatrixColumn<C>[];
  leadingColumns?: readonly RelationalMatrixLeadingColumn<R>[];
  trailingColumns?: readonly RelationalMatrixTrailingColumn<R>[];
  renderRowHeader: (row: FlattenedMatrixRow<R>) => ReactNode;
  /** Plain-text row label for TSV export (falls back to `row.id`). */
  getRowExportLabel?: (row: FlattenedMatrixRow<R>) => string;
  /** When false, renders flat row headers without `TreeNodeCell` chevron lane. */
  rowIndent?: boolean;
  rowLeading?: (row: FlattenedMatrixRow<R>) => ReactNode;
  rowTrailing?: (row: FlattenedMatrixRow<R>) => ReactNode;
  rowClassName?: (row: FlattenedMatrixRow<R>) => string | undefined;
  onToggleRowExpand?: (id: string) => void;
  renderColumnHeader: (column: RelationalMatrixColumn<C>) => ReactNode;
  /** Render header controls beside the matrix sort/selection button. */
  interactiveColumnHeaders?: boolean;
  renderGroupHeader?: (
    groupKey: string,
    columns: RelationalMatrixColumn<C>[],
  ) => ReactNode;
  getCell: (
    row: FlattenedMatrixRow<R>,
    column: RelationalMatrixColumn<C>,
  ) => RelationalMatrixCell | null;
  /** Optional replacement content spanning all matrix columns for collapsed remainder rows. */
  getCollapsedRowContent?: (row: FlattenedMatrixRow<R>) => ReactNode | null;
  selection?: RelationalMatrixSelection | null;
  onSelect?: (selection: RelationalMatrixSelection) => void;
  /** Optional callback for Escape key clearing selection (defaults to `onSelect({ rowId: null, columnKey: null })`). */
  onClearSelection?: () => void;
  footer?: readonly CrossTabFooterRow[];
  surface?: "card" | "background";
  density?: "default" | "compact";
  /** Column header orientation (`auto` uses 45° slanted headers when >6 columns). */
  columnHeaderLayout?: RelationalMatrixHeaderLayout;
  /** Optional fixed column geometry (switches table to `table-fixed` + `<colgroup>`). */
  fixedLayout?: { rowHeader: number; column: number; trailing?: number };
  /** Drop cell padding on data and trailing cells when callers supply full-bleed buttons. */
  bareCells?: boolean;
  /** Label for the raw value pill when `% Row` / `% Col` readout is available (e.g. `"$"` or `"#"`). */
  valueModeLabel?: string;
  /** When true, automatically hides columns that are empty across the currently visible rows. */
  hasActiveFilter?: boolean;
  /** Hide the `% Row` / `% Col` readout toggle when cells are non-additive (e.g. unit rates). */
  hideValueMode?: boolean;
  /** Hide the built-in matrix utility bar (readout toggle, sort, empty cols, Copy TSV). */
  hideToolbar?: boolean;
  /** Optional scroll-container class override. */
  containerClassName?: string;
  emptyMessage?: ReactNode;
  caption?: ReactNode;
  className?: string;
}

function resolveActiveMatrixCoord<
  R extends { id: string },
  C extends { key: string },
>({
  selectable,
  visibleRows,
  visibleColumns,
  focusedCoord,
  selection,
}: {
  selectable: boolean;
  visibleRows: readonly R[];
  visibleColumns: readonly C[];
  focusedCoord: string | null;
  selection?: RelationalMatrixSelection | null;
}): string | null {
  if (!selectable || visibleRows.length === 0) return null;
  if (focusedCoord) {
    const [rStr, cStr] = focusedCoord.split(":");
    const r = Number(rStr);
    const c = Number(cStr);
    if (
      Number.isInteger(r) &&
      Number.isInteger(c) &&
      r >= 0 &&
      r < visibleRows.length &&
      c >= -1 &&
      c < visibleColumns.length
    ) {
      return focusedCoord;
    }
  }
  if (selection?.rowId) {
    const selectedRowIdx = visibleRows.findIndex(
      (row) => row.id === selection.rowId,
    );
    if (selectedRowIdx >= 0) {
      if (selection.columnKey) {
        const selectedColIdx = visibleColumns.findIndex(
          (col) => col.key === selection.columnKey,
        );
        if (selectedColIdx >= 0) return `${selectedRowIdx}:${selectedColIdx}`;
      }
      return `${selectedRowIdx}:-1`;
    }
  }
  return "0:-1";
}

function stepMatrixCoord({
  key,
  jumpAll,
  rowIdx,
  colIdx,
  rowCount,
  colCount,
}: {
  key: string;
  jumpAll: boolean;
  rowIdx: number;
  colIdx: number;
  rowCount: number;
  colCount: number;
}): { row: number; col: number } | null {
  switch (key) {
    case "ArrowDown":
      return { row: Math.min(rowCount - 1, rowIdx + 1), col: colIdx };
    case "ArrowUp":
      return { row: Math.max(0, rowIdx - 1), col: colIdx };
    case "ArrowRight":
      return { row: rowIdx, col: Math.min(colCount - 1, colIdx + 1) };
    case "ArrowLeft":
      return { row: rowIdx, col: Math.max(-1, colIdx - 1) };
    case "Home":
      return { row: jumpAll ? 0 : rowIdx, col: -1 };
    case "End":
      return {
        row: jumpAll ? rowCount - 1 : rowIdx,
        col: colCount - 1,
      };
    default:
      return null;
  }
}

function resolveMatrixFocusTarget(
  grid: HTMLDivElement | null,
  rowIdx: number,
  nextRow: number,
  nextCol: number,
): { button: HTMLElement; col: number } | null {
  const exact = grid?.querySelector<HTMLElement>(
    `[data-matrix-cell="${nextRow}:${nextCol}"]`,
  );
  if (exact) return { button: exact, col: nextCol };
  if (nextRow === rowIdx && nextCol === -1) return null;
  const fallback = grid?.querySelector<HTMLElement>(
    `[data-matrix-cell="${nextRow}:-1"]`,
  );
  return fallback ? { button: fallback, col: -1 } : null;
}

function resolveCellMarker(
  cell: RelationalMatrixCell | null,
): RelationalMatrixCellMarker | null {
  if (!cell) return null;
  if (cell.marker) return cell.marker;
  if (cell.tone === "destructive") return "unclassified";
  if (cell.tone === "warning") return "override";
  return null;
}

function CellMarkerCue({ marker }: { marker: RelationalMatrixCellMarker }) {
  if (marker === "unclassified") {
    return (
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-px right-px size-1.5 rounded-full bg-destructive"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-px right-px size-1.5 rotate-45 bg-warning-ink"
    />
  );
}

const leadingWidth = (column: { width?: string }) =>
  column.width ?? `${LEADING_COL_WIDTH_REM}rem`;

function leadingStickyStyle(
  index: number,
  leadingColumns: readonly { width?: string }[],
) {
  const prevWidth = leadingColumns
    .slice(0, index)
    .reduce<string>((acc, col) => `${acc} + ${leadingWidth(col)}`, "0rem");
  const selfWidth = leadingWidth(leadingColumns[index]!);
  return {
    left: `calc(var(--rm-row-w) + ${prevWidth})`,
    width: selfWidth,
    minWidth: selfWidth,
  };
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return "";
}

function MatrixToolbar<C>({
  hasNumericCells,
  hideValueMode,
  valueModeLabel,
  valueMode,
  onValueModeChange,
  activeColumn,
  sort,
  onToggleSort,
  onClearSort,
  emptyColumnCount,
  hideEmptyColumns,
  totalColumns,
  visibleColumnsCount,
  onToggleHideEmpty,
  showAngleToggle,
  isAngled,
  onToggleAngle,
  copied,
  onCopyTsv,
}: {
  hasNumericCells: boolean;
  hideValueMode: boolean;
  valueModeLabel: string;
  valueMode: MatrixValueMode;
  onValueModeChange: (mode: MatrixValueMode) => void;
  activeColumn: RelationalMatrixColumn<C> | null;
  sort: MatrixColumnSort | null;
  onToggleSort: (columnKey: string) => void;
  onClearSort: () => void;
  emptyColumnCount: number;
  hideEmptyColumns: boolean;
  totalColumns: number;
  visibleColumnsCount: number;
  onToggleHideEmpty: () => void;
  showAngleToggle: boolean;
  isAngled: boolean;
  onToggleAngle: () => void;
  copied: boolean;
  onCopyTsv: () => void;
}) {
  const sortTargetKey = activeColumn?.key ?? sort?.columnKey ?? null;
  const sortTargetLabel =
    activeColumn?.exportLabel ??
    activeColumn?.title ??
    activeColumn?.key ??
    sort?.columnKey ??
    null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-well/45 px-3 py-1.5 text-2xs">
      <div className="flex flex-wrap items-center gap-1.5">
        {hasNumericCells && !hideValueMode && (
          <fieldset className="m-0 inline-flex items-center rounded-control border border-border bg-sheet p-0.5">
            <legend className="sr-only">Cell value readout</legend>
            {(
              [
                { value: "raw", label: valueModeLabel },
                { value: "row-pct", label: "% Row" },
                { value: "col-pct", label: "% Col" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={valueMode === opt.value}
                onClick={() => onValueModeChange(opt.value)}
                className={cn(
                  "rounded-chip px-2 py-0.5 font-medium transition-colors duration-(--brand-motion-fast)",
                  valueMode === opt.value
                    ? "bg-fill-2 text-foreground-strong"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </fieldset>
        )}

        {hasNumericCells && sortTargetKey && sortTargetLabel && (
          <div className="inline-flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant={
                sort?.columnKey === sortTargetKey ? "secondary" : "outline"
              }
              onClick={() => onToggleSort(sortTargetKey)}
              title="Sort rows by this column (or Shift+click any column header)"
            >
              Sort: {sortTargetLabel}{" "}
              {sort?.columnKey === sortTargetKey
                ? sort.direction === "desc"
                  ? "↓"
                  : "↑"
                : "⇅"}
            </Button>
            {sort && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="Clear column sort"
                onClick={onClearSort}
              >
                <CloseIcon aria-hidden="true" className="size-3" />
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {(emptyColumnCount > 0 || hideEmptyColumns) && (
          <Button
            type="button"
            size="xs"
            variant={hideEmptyColumns ? "secondary" : "outline"}
            onClick={onToggleHideEmpty}
          >
            {hideEmptyColumns
              ? `Showing ${visibleColumnsCount}/${totalColumns} cols`
              : `Hide ${emptyColumnCount} empty`}
          </Button>
        )}

        {showAngleToggle && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onToggleAngle}
            title="Switch between 45° slanted and flat column headers"
          >
            {isAngled ? "45° headers" : "Flat headers"}
          </Button>
        )}

        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={onCopyTsv}
          title="Copy visible matrix as tab-separated values for Sheets or Excel"
        >
          {copied ? (
            <>
              <CheckIcon aria-hidden="true" className="size-3 text-positive" />
              Copied
            </>
          ) : (
            <>
              <CopyIcon aria-hidden="true" className="size-3" />
              Copy TSV
            </>
          )}
        </Button>
      </div>
    </div>
  );
}

function MatrixHeader<R, C>({
  cornerLabel,
  leadingColumns,
  trailingColumns,
  columns,
  runs,
  renderGroupHeader,
  renderColumnHeader,
  interactiveColumnHeaders,
  selection,
  onSelect,
  allowHeaderSort,
  sort,
  onToggleSort,
  hoveredColKey,
  onHoverCol,
  sticky,
  surfaceBg,
  isAngled,
  density,
  hasFixedLayout,
}: {
  cornerLabel: ReactNode;
  leadingColumns: readonly RelationalMatrixLeadingColumn<R>[];
  trailingColumns: readonly RelationalMatrixTrailingColumn<R>[];
  columns: readonly RelationalMatrixColumn<C>[];
  runs: ReturnType<typeof groupColumnRuns<C>>;
  renderGroupHeader?: RelationalMatrixProps<R, C>["renderGroupHeader"];
  renderColumnHeader: RelationalMatrixProps<R, C>["renderColumnHeader"];
  selection?: RelationalMatrixSelection | null;
  onSelect?: (selection: RelationalMatrixSelection) => void;
  allowHeaderSort: boolean;
  interactiveColumnHeaders: boolean;
  sort: MatrixColumnSort | null;
  onToggleSort: (columnKey: string) => void;
  hoveredColKey: string | null;
  onHoverCol: (columnKey: string | null) => void;
  sticky: string;
  surfaceBg: string;
  isAngled: boolean;
  density: "default" | "compact";
  hasFixedLayout: boolean;
}) {
  const showGroupOnTop = Boolean(renderGroupHeader && !isAngled);
  const showGroupUnderAngled = Boolean(renderGroupHeader && isAngled);

  const handleHeaderClick = (
    columnKey: string,
    event: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (!onSelect || event.shiftKey) {
      onToggleSort(columnKey);
      return;
    }
    onSelect({ rowId: null, columnKey });
  };

  const renderGroupRow = (angledBand: boolean) => {
    if (!renderGroupHeader) return null;
    return (
      <tr className={angledBand ? cn(headRule, "bg-well/85") : "eyebrow"}>
        <th
          scope="col"
          aria-label={angledBand ? "Row hierarchy group band" : "Row hierarchy"}
          className={cn(
            sticky,
            "z-30 border-r border-hairline-strong bg-well px-3 py-1",
            !hasFixedLayout &&
              "w-(--rm-row-w) max-w-(--rm-row-w) min-w-(--rm-row-w)",
          )}
        />
        {leadingColumns.map((col, index) => (
          <th
            key={col.key}
            scope="col"
            aria-label={typeof col.header === "string" ? col.header : col.key}
            style={leadingStickyStyle(index, leadingColumns)}
            className="sticky z-30 border-r border-border bg-well px-2 py-1"
          />
        ))}
        {runs.map((run) => (
          <th
            key={run.columns[0]?.key ?? run.groupKey}
            scope="colgroup"
            colSpan={run.columns.length}
            className={
              angledBand
                ? "border-l border-hairline-strong bg-well px-1 py-1 text-left text-2xs font-medium text-muted-foreground"
                : "border-l border-border bg-well px-2 py-1 text-left font-medium"
            }
          >
            {run.groupKey === undefined ||
            (angledBand && run.columns.length === 1) ? null : angledBand ? (
              <span
                style={{
                  maxWidth: `${Math.max(1.75, run.columns.length * ANGLED_COL_WIDTH_REM - 0.5)}rem`,
                }}
                className="block truncate"
              >
                {renderGroupHeader(run.groupKey, run.columns)}
              </span>
            ) : (
              renderGroupHeader(run.groupKey, run.columns)
            )}
          </th>
        ))}
        {trailingColumns.map((col) => (
          <th
            key={col.key}
            scope="col"
            aria-label={typeof col.header === "string" ? col.header : col.key}
            className={cn(
              "border-l border-border bg-well px-2 py-1",
              col.stickyRight && ["sticky z-30", col.stickyRight, surfaceBg],
            )}
          />
        ))}
      </tr>
    );
  };

  return (
    <thead
      className={cn(
        "sticky top-0 z-20",
        isAngled ? "bg-sheet" : "bg-well/95 backdrop-blur-xs",
      )}
    >
      {showGroupOnTop && renderGroupRow(false)}

      <tr
        className={cn(
          showGroupUnderAngled ? "eyebrow" : headRule,
          isAngled && "bg-sheet",
        )}
      >
        <th
          scope="col"
          className={cn(
            sticky,
            "z-30 border-r border-hairline-strong px-3 text-left align-bottom font-medium",
            !hasFixedLayout &&
              "w-(--rm-row-w) max-w-(--rm-row-w) min-w-(--rm-row-w)",
            isAngled ? "bg-sheet py-2" : "bg-well",
            !isAngled && (density === "compact" ? "py-1.5" : "py-2"),
          )}
        >
          {cornerLabel}
        </th>
        {leadingColumns.map((col, index) => (
          <th
            key={col.key}
            scope="col"
            style={leadingStickyStyle(index, leadingColumns)}
            className={cn(
              "sticky z-30 border-r border-border px-2 align-bottom font-medium whitespace-nowrap",
              isAngled ? "bg-sheet py-2" : "bg-well",
              !isAngled && (density === "compact" ? "py-1.5" : "py-2"),
              col.align === "right" ? "text-right" : "text-left",
              col.headerClassName,
            )}
          >
            {col.header}
          </th>
        ))}

        {columns.map((column, colIdx) => {
          const colSelected =
            selection?.columnKey === column.key && selection?.rowId === null;
          const isHovered = hoveredColKey === column.key;
          const isSorted = sort?.columnKey === column.key;
          const sortDirection = isSorted ? sort.direction : null;

          const header = renderColumnHeader(column);
          const label = column.exportLabel ?? column.title ?? column.key;
          const separateHeaderAction =
            interactiveColumnHeaders && (onSelect || allowHeaderSort);
          const independentControl = separateHeaderAction ? (
            <button
              type="button"
              aria-label={onSelect ? `Select ${label}` : `Sort by ${label}`}
              aria-pressed={onSelect ? colSelected : isSorted}
              onClick={(event) => handleHeaderClick(column.key, event)}
              className="inline-flex items-center rounded-chip px-1 text-primary hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <SortGlyph direction={sortDirection} />
            </button>
          ) : null;
          const sortHint = onSelect
            ? "Shift+click to sort"
            : allowHeaderSort
              ? "Click to sort"
              : undefined;

          if (isAngled) {
            return (
              <th
                key={column.key}
                scope="col"
                title={
                  column.title
                    ? sortHint
                      ? `${column.title} (${sortHint})`
                      : column.title
                    : sortHint
                }
                onMouseEnter={() => onHoverCol(column.key)}
                onMouseLeave={() => onHoverCol(null)}
                className={cn(
                  "relative h-26 w-9.5 min-w-9.5 p-0 align-bottom font-medium",
                  column.headerClassName,
                )}
              >
                <div
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute bottom-0 left-0 h-26 w-full origin-bottom-left -skew-x-45 border-t border-l border-border bg-well/80 transition-colors duration-(--brand-motion-fast)",
                    colIdx === columns.length - 1 && "border-r",
                    isHovered && "bg-fill-2",
                    colSelected && "border-l-ring bg-fill-3",
                  )}
                />
                {(onSelect || allowHeaderSort) && !interactiveColumnHeaders ? (
                  <button
                    type="button"
                    aria-label={
                      column.exportLabel ?? column.title ?? column.key
                    }
                    onClick={(event) => handleHeaderClick(column.key, event)}
                    aria-pressed={onSelect ? colSelected : isSorted}
                    className="group/th relative z-10 block h-full w-full cursor-pointer text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span
                      className={cn(
                        "pointer-events-none absolute bottom-2 left-[calc(50%+0.5rem)] flex size-0 -rotate-45 items-center",
                        colSelected
                          ? "font-semibold text-foreground-strong"
                          : "text-foreground",
                      )}
                    >
                      <span className="inline-flex max-w-30 shrink-0 items-center gap-1 overflow-hidden text-2xs leading-none whitespace-nowrap">
                        {header}
                        {sortDirection && (
                          <SortGlyph direction={sortDirection} />
                        )}
                      </span>
                    </span>
                  </button>
                ) : (
                  <span
                    className={cn(
                      "absolute bottom-2 left-[calc(50%+0.5rem)] z-10 flex size-0 -rotate-45 items-center",
                      !interactiveColumnHeaders && "pointer-events-none",
                    )}
                  >
                    <span className="inline-flex max-w-30 shrink-0 items-center gap-1 overflow-hidden text-2xs leading-none whitespace-nowrap">
                      {header}
                      {independentControl}
                    </span>
                  </span>
                )}
              </th>
            );
          }

          return (
            <th
              key={column.key}
              scope="col"
              title={
                column.title
                  ? sortHint
                    ? `${column.title} (${sortHint})`
                    : column.title
                  : sortHint
              }
              onMouseEnter={() => onHoverCol(column.key)}
              onMouseLeave={() => onHoverCol(null)}
              className={cn(
                !hasFixedLayout && "min-w-20",
                "border-l border-hairline-soft bg-well px-2 text-right align-bottom font-medium whitespace-nowrap transition-colors duration-(--brand-motion-fast)",
                density === "compact" ? "py-1.5" : "py-2",
                isHovered && "bg-fill-2",
                colSelected && "bg-fill-3 text-foreground-strong",
                column.headerClassName,
              )}
            >
              {(onSelect || allowHeaderSort) && !interactiveColumnHeaders ? (
                <button
                  type="button"
                  onClick={(event) => handleHeaderClick(column.key, event)}
                  aria-pressed={onSelect ? colSelected : isSorted}
                  className="inline-flex w-full cursor-pointer items-center justify-end gap-1 rounded-chip px-1 py-0.5 text-right transition-colors duration-(--brand-motion-fast) hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {header}
                  {sortDirection && <SortGlyph direction={sortDirection} />}
                </button>
              ) : (
                <span className="inline-flex items-center gap-1">
                  {header}
                  {independentControl}
                </span>
              )}
            </th>
          );
        })}

        {trailingColumns.map((col) => (
          <th
            key={col.key}
            scope="col"
            style={
              !hasFixedLayout && col.width
                ? { width: col.width, minWidth: col.width }
                : undefined
            }
            className={cn(
              "border-l border-border px-2 align-bottom font-medium whitespace-nowrap",
              isAngled ? "relative z-20 bg-sheet py-2" : "bg-well",
              !isAngled && (density === "compact" ? "py-1.5" : "py-2"),
              col.align === "right" ? "text-right" : "text-left",
              col.stickyRight && ["sticky z-30", col.stickyRight, surfaceBg],
              col.headerClassName,
            )}
          >
            {col.header}
          </th>
        ))}
      </tr>

      {showGroupUnderAngled && renderGroupRow(true)}
    </thead>
  );
}

/**
 * Reusable interactive hierarchical cross-tab matrix. Pairs collapsible tree
 * rows (with sticky row headers and sticky leading summary columns) against
 * flat or grouped columns (45° slanted parallelograms by default on wide grids),
 * crosshair hover, keyboard navigation, column sorting, `% Row` / `% Col`
 * readouts, auto-hiding empty columns, and one-click TSV export.
 */
export function RelationalMatrix<R, C>({
  cornerLabel,
  rows,
  columns,
  leadingColumns = [],
  trailingColumns = [],
  renderRowHeader,
  getRowExportLabel,
  rowIndent = true,
  rowLeading,
  rowTrailing,
  rowClassName,
  onToggleRowExpand,
  renderColumnHeader,
  interactiveColumnHeaders = false,
  renderGroupHeader,
  getCell,
  getCollapsedRowContent,
  selection,
  onSelect,
  onClearSelection,
  footer,
  surface = "card",
  density = "compact",
  columnHeaderLayout = "auto",
  fixedLayout,
  bareCells = false,
  valueModeLabel = "$",
  hasActiveFilter = false,
  hideValueMode = false,
  hideToolbar = false,
  containerClassName,
  emptyMessage = "No matching rows.",
  caption,
  className,
}: RelationalMatrixProps<R, C>) {
  const sticky = surface === "card" ? stickyRowHeaderCard : stickyRowHeaderPage;
  const surfaceBg = surface === "card" ? "bg-card" : "bg-background";
  const valueCell = density === "compact" ? cellMonoDense : cellMono;
  const gridRef = useRef<HTMLDivElement>(null);
  const hasFixedLayout = Boolean(fixedLayout);

  const [hoveredColKey, setHoveredColKey] = useState<string | null>(null);
  const [focusedCoord, setFocusedCoord] = useState<string | null>(null);
  const [valueMode, setValueMode] = useState<MatrixValueMode>("raw");
  const [sort, setSort] = useState<MatrixColumnSort | null>(null);
  const [hideEmptyOverride, setHideEmptyOverride] = useState<boolean | null>(
    null,
  );
  const [angleOverride, setAngleOverride] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // Evaluate cells once per render for the visible row × column space so
  // empty-column detection, sorting, `% Row` / `% Col`, and TSV stay in sync.
  const evaluated = useMemo(() => {
    const cellMap = new Map<string, RelationalMatrixCell | null>();
    const nonEmptyCols = new Set<string>();
    let hasNumericCells = false;

    for (const row of rows) {
      for (const col of columns) {
        const cell = getCell(row, col);
        cellMap.set(`${row.id}\0${col.key}`, cell);
        if (cell != null) {
          nonEmptyCols.add(col.key);
          if (cell.numericValue != null && Number.isFinite(cell.numericValue)) {
            hasNumericCells = true;
          }
        }
      }
    }

    return { cellMap, nonEmptyCols, hasNumericCells };
  }, [rows, columns, getCell]);

  const emptyColumnCount = columns.length - evaluated.nonEmptyCols.size;
  const hideEmptyColumns =
    hideEmptyOverride ?? (hasActiveFilter && emptyColumnCount > 0);

  const visibleColumns = useMemo(
    () =>
      hideEmptyColumns
        ? columns.filter((col) => evaluated.nonEmptyCols.has(col.key))
        : columns,
    [columns, hideEmptyColumns, evaluated.nonEmptyCols],
  );

  const activeSort = useMemo(
    () =>
      sort && visibleColumns.some((col) => col.key === sort.columnKey)
        ? sort
        : null,
    [sort, visibleColumns],
  );

  const visibleRows = useMemo(() => {
    if (!activeSort) return rows;
    return sortFlattenedMatrixRows(
      rows,
      (row) => {
        const cell = evaluated.cellMap.get(
          `${row.id}\0${activeSort.columnKey}`,
        );
        return cell?.numericValue ?? null;
      },
      activeSort.direction,
    );
  }, [rows, activeSort, evaluated.cellMap]);

  // Column shares sum only top-level visible rows so descendants are counted once.
  const shareTotals = useMemo(() => {
    const totals = new Map<string, number>();
    if (valueMode === "raw" || !evaluated.hasNumericCells) return totals;
    const minDepth =
      valueMode === "col-pct"
        ? visibleRows.reduce((min, row) => Math.min(min, row.depth), Infinity)
        : 0;

    for (const row of visibleRows) {
      if (valueMode === "col-pct" && row.depth !== minDepth) continue;
      for (const col of visibleColumns) {
        const val = evaluated.cellMap.get(
          `${row.id}\0${col.key}`,
        )?.numericValue;
        if (val == null || !Number.isFinite(val)) continue;
        const key = valueMode === "row-pct" ? row.id : col.key;
        totals.set(key, (totals.get(key) ?? 0) + val);
      }
    }
    return totals;
  }, [valueMode, evaluated, visibleRows, visibleColumns]);

  const isAngled =
    columnHeaderLayout === "angled"
      ? true
      : columnHeaderLayout === "horizontal"
        ? false
        : (angleOverride ?? visibleColumns.length > ANGLED_COLUMN_THRESHOLD);

  const showAngleToggle =
    columnHeaderLayout === "auto" && visibleColumns.length > 4;

  const runs = renderGroupHeader ? groupColumnRuns(visibleColumns) : [];
  const totalCols =
    1 + leadingColumns.length + visibleColumns.length + trailingColumns.length;
  const fixedTableWidth = fixedLayout
    ? fixedLayout.rowHeader +
      visibleColumns.length * fixedLayout.column +
      trailingColumns.length * (fixedLayout.trailing ?? fixedLayout.column)
    : undefined;
  const tableWidth =
    fixedTableWidth !== undefined && leadingColumns.length
      ? `calc(${fixedTableWidth}px + ${leadingColumns.map(leadingWidth).join(" + ")})`
      : fixedTableWidth;

  const activeColumn = selection?.columnKey
    ? (visibleColumns.find((col) => col.key === selection.columnKey) ?? null)
    : null;

  const toggleSort = (columnKey: string) => {
    setSort((current) => {
      if (!current || current.columnKey !== columnKey) {
        return { columnKey, direction: "desc" };
      }
      if (current.direction === "desc") {
        return { columnKey, direction: "asc" };
      }
      return null;
    });
  };

  const cellShare = (
    rowId: string,
    colKey: string,
    value: number | null | undefined,
  ): string | undefined => {
    if (valueMode === "raw" || value == null) return undefined;
    const total =
      shareTotals.get(valueMode === "row-pct" ? rowId : colKey) ?? 0;
    return formatSharePercent(value, total);
  };

  const handleCopyTsv = () => {
    const tsv = buildMatrixTsv({
      cornerLabel: textOf(cornerLabel) || "Row",
      leadingHeaders: leadingColumns.map(
        (col) => textOf(col.header) || col.key,
      ),
      columnHeaders: [
        ...visibleColumns.map((col) => col.exportLabel ?? col.title ?? col.key),
        ...trailingColumns.map((col) => textOf(col.header) || col.key),
      ],
      rows: visibleRows.map((row) => ({
        depth: row.depth,
        label: getRowExportLabel?.(row) ?? row.id,
        leadingValues: leadingColumns.map(
          (col) => col.exportValue?.(row) ?? textOf(col.cell(row)),
        ),
        cellValues: [
          ...visibleColumns.map((col) => {
            const cell = evaluated.cellMap.get(`${row.id}\0${col.key}`) ?? null;
            if (!cell) return "";
            return (
              cellShare(row.id, col.key, cell.numericValue) ??
              cell.exportText ??
              textOf(cell.content)
            );
          }),
          ...trailingColumns.map(
            (col) => col.exportValue?.(row) ?? textOf(col.cell(row)),
          ),
        ],
      })),
      footerRows: footer?.map((f) => ({
        label: textOf(f.label) || f.key,
        leadingValues: leadingColumns.map(
          (col) =>
            f.exportPinnedCell?.(col.key) ?? textOf(f.pinnedCell?.(col.key)),
        ),
        cellValues: [
          ...visibleColumns.map(
            (col, idx) =>
              f.exportCell?.(col.key, idx) ?? textOf(f.cell(col.key, idx)),
          ),
          ...trailingColumns.map(
            (col) =>
              f.exportPinnedCell?.(col.key) ?? textOf(f.pinnedCell?.(col.key)),
          ),
        ],
      })),
    });

    void copyTextWithToast(tsv, "Matrix copied").then((ok) => {
      if (ok) setCopied(true);
    });
  };

  const activeCoord = useMemo(
    () =>
      resolveActiveMatrixCoord({
        selectable: Boolean(onSelect),
        visibleRows,
        visibleColumns,
        focusedCoord,
        selection,
      }),
    [onSelect, visibleRows, visibleColumns, focusedCoord, selection],
  );

  const handleGridKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
    if (event.key === "Escape") {
      if (onClearSelection) onClearSelection();
      else onSelect?.({ rowId: null, columnKey: null });
      return;
    }

    const coord = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      "[data-matrix-cell]",
    )?.dataset.matrixCell;
    if (!coord) return;
    const [rStr, cStr] = coord.split(":");
    const rowIdx = Number(rStr);
    const colIdx = Number(cStr);
    if (!Number.isInteger(rowIdx) || !Number.isInteger(colIdx)) return;

    const currentRow = visibleRows[rowIdx];
    if (colIdx === -1 && currentRow?.hasChildren && onToggleRowExpand) {
      if (
        (event.key === "ArrowRight" && !currentRow.expanded) ||
        (event.key === "ArrowLeft" && currentRow.expanded)
      ) {
        event.preventDefault();
        onToggleRowExpand(currentRow.id);
        return;
      }
    }

    const stepped = stepMatrixCoord({
      key: event.key,
      jumpAll: event.ctrlKey || event.metaKey,
      rowIdx,
      colIdx,
      rowCount: visibleRows.length,
      colCount: visibleColumns.length,
    });
    if (!stepped || (stepped.row === rowIdx && stepped.col === colIdx)) return;
    event.preventDefault();

    const resolved = resolveMatrixFocusTarget(
      gridRef.current,
      rowIdx,
      stepped.row,
      stepped.col,
    );
    if (!resolved) return;
    setFocusedCoord(`${stepped.row}:${resolved.col}`);
    resolved.button.focus();
    resolved.button.scrollIntoView({ block: "nearest", inline: "nearest" });

    const targetRow = visibleRows[stepped.row];
    if (onSelect && targetRow) {
      const targetCol = resolved.col >= 0 ? visibleColumns[resolved.col] : null;
      onSelect({ rowId: targetRow.id, columnKey: targetCol?.key ?? null });
    }
  };

  return (
    <CellSurfaceProvider value="table">
      <div
        ref={gridRef}
        data-slot="relational-matrix"
        style={
          fixedLayout
            ? ({ "--rm-row-w": `${fixedLayout.rowHeader}px` } as CSSProperties)
            : undefined
        }
        className={cn(
          "overflow-hidden rounded-sheet border border-border bg-sheet [--rm-row-w:11rem] sm:[--rm-row-w:15rem]",
          className,
        )}
      >
        {!hideToolbar && columns.length > 0 && (
          <MatrixToolbar
            hasNumericCells={evaluated.hasNumericCells}
            hideValueMode={hideValueMode}
            valueModeLabel={valueModeLabel}
            valueMode={valueMode}
            onValueModeChange={setValueMode}
            activeColumn={activeColumn}
            sort={activeSort}
            onToggleSort={toggleSort}
            onClearSort={() => setSort(null)}
            emptyColumnCount={emptyColumnCount}
            hideEmptyColumns={hideEmptyColumns}
            totalColumns={columns.length}
            visibleColumnsCount={visibleColumns.length}
            onToggleHideEmpty={() => setHideEmptyOverride(!hideEmptyColumns)}
            showAngleToggle={showAngleToggle}
            isAngled={isAngled}
            onToggleAngle={() => setAngleOverride(!isAngled)}
            copied={copied}
            onCopyTsv={handleCopyTsv}
          />
        )}

        <Table
          layout={hasFixedLayout ? "fixed" : "content"}
          onKeyDown={handleGridKeyDown}
          containerClassName={cn(
            "max-h-[72vh] overflow-auto",
            isAngled && trailingColumns.length === 0 && "pr-20",
            containerClassName,
          )}
          className={cn(
            "border-collapse text-left",
            hasFixedLayout
              ? "table-fixed"
              : cn("w-max", !isAngled && "min-w-full"),
          )}
          style={tableWidth != null ? { width: tableWidth } : undefined}
        >
          {caption && <caption className="sr-only">{caption}</caption>}

          {fixedLayout && (
            <colgroup>
              <col style={{ width: fixedLayout.rowHeader }} />
              {leadingColumns.map((col) => (
                <col key={col.key} style={{ width: leadingWidth(col) }} />
              ))}
              {visibleColumns.map((col) => (
                <col key={col.key} style={{ width: fixedLayout.column }} />
              ))}
              {trailingColumns.map((col) => (
                <col
                  key={col.key}
                  style={{
                    width: fixedLayout.trailing ?? fixedLayout.column,
                  }}
                />
              ))}
            </colgroup>
          )}

          <MatrixHeader
            cornerLabel={cornerLabel}
            leadingColumns={leadingColumns}
            trailingColumns={trailingColumns}
            columns={visibleColumns}
            runs={runs}
            renderGroupHeader={renderGroupHeader}
            renderColumnHeader={renderColumnHeader}
            interactiveColumnHeaders={interactiveColumnHeaders}
            selection={selection}
            onSelect={onSelect}
            allowHeaderSort={!onSelect && evaluated.hasNumericCells}
            sort={activeSort}
            onToggleSort={toggleSort}
            hoveredColKey={hoveredColKey}
            onHoverCol={setHoveredColKey}
            sticky={sticky}
            surfaceBg={surfaceBg}
            isAngled={isAngled}
            density={density}
            hasFixedLayout={hasFixedLayout}
          />

          <tbody>
            {visibleRows.map((row, rowIdx) => {
              const rowSelected =
                selection?.rowId === row.id && selection?.columnKey === null;
              const collapsedContent = getCollapsedRowContent?.(row) ?? null;
              const rowHeaderCoord = `${rowIdx}:-1`;
              const rowHeaderInner = onSelect ? (
                <button
                  type="button"
                  data-matrix-cell={rowHeaderCoord}
                  tabIndex={activeCoord === rowHeaderCoord ? 0 : -1}
                  onFocus={() => setFocusedCoord(rowHeaderCoord)}
                  onClick={() => onSelect({ rowId: row.id, columnKey: null })}
                  aria-pressed={rowSelected}
                  className={cn(
                    "flex w-full min-w-0 items-center overflow-hidden rounded-chip px-1 py-0.5 text-left hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    row.depth === 0 && "font-medium",
                  )}
                >
                  {renderRowHeader(row)}
                </button>
              ) : (
                renderRowHeader(row)
              );

              return (
                <tr
                  key={row.id}
                  className={cn(
                    "group/row focus-within:bg-muted/20 hover:bg-muted/20",
                    bodyRule,
                    rowIndent && row.depth === 0 && "font-medium",
                    !row.matched && "text-muted-foreground",
                    rowClassName?.(row),
                  )}
                >
                  <th
                    scope="row"
                    className={cn(
                      sticky,
                      "z-10 overflow-hidden border-r border-hairline-strong px-3 text-left font-normal",
                      !hasFixedLayout &&
                        "w-(--rm-row-w) max-w-(--rm-row-w) min-w-(--rm-row-w)",
                      density === "compact" ? "py-1 text-xs" : "py-1.5 text-sm",
                      "group-focus-within/row:bg-well/70 group-hover/row:bg-well/70",
                      rowSelected && "bg-fill-2 font-medium",
                    )}
                  >
                    {rowIndent ? (
                      <TreeNodeCell
                        depth={row.depth}
                        canExpand={Boolean(
                          onToggleRowExpand && row.hasChildren,
                        )}
                        isExpanded={row.expanded}
                        onToggle={() => onToggleRowExpand?.(row.id)}
                        alignTopLevelLeaves
                        dimmed={!row.matched}
                        leading={rowLeading?.(row)}
                        trailing={rowTrailing?.(row)}
                      >
                        {rowHeaderInner}
                      </TreeNodeCell>
                    ) : (
                      <div className="flex min-w-0 items-center gap-1.5">
                        {rowLeading?.(row)}
                        <div className="min-w-0 flex-1 overflow-hidden">
                          {rowHeaderInner}
                        </div>
                        {rowTrailing?.(row)}
                      </div>
                    )}
                  </th>

                  {leadingColumns.map((col, index) => (
                    <td
                      key={col.key}
                      style={leadingStickyStyle(index, leadingColumns)}
                      className={cn(
                        sticky,
                        "z-10 border-r border-border px-2 whitespace-nowrap",
                        "group-focus-within/row:bg-well/70 group-hover/row:bg-well/70",
                        col.align === "right" &&
                          "text-right font-mono text-2xs tabular-nums",
                        col.cellClassName,
                      )}
                    >
                      {col.cell(row)}
                    </td>
                  ))}

                  {collapsedContent != null ? (
                    <td
                      colSpan={visibleColumns.length}
                      className="border-l border-hairline-soft px-2 py-1 text-center text-xs text-muted-foreground"
                    >
                      {collapsedContent}
                    </td>
                  ) : (
                    visibleColumns.map((column, colIdx) => {
                      const cell =
                        evaluated.cellMap.get(`${row.id}\0${column.key}`) ??
                        null;
                      const isSelected =
                        selection?.rowId === row.id &&
                        selection?.columnKey === column.key;
                      const isHoveredCol = hoveredColKey === column.key;
                      const toneClass = cell?.tone
                        ? CELL_TONE_CLASSES[cell.tone]
                        : "";
                      const heatClass =
                        cell?.heatBucket !== undefined
                          ? HEAT_CLASSES[cell.heatBucket]
                          : "";
                      const marker = resolveCellMarker(cell);
                      const share = cellShare(
                        row.id,
                        column.key,
                        cell?.numericValue,
                      );
                      const display =
                        share ?? (cell ? cell.content : EMPTY_MARK);
                      const widthClass = isAngled ? "w-9.5 min-w-9.5" : "";

                      if (!onSelect) {
                        return (
                          <td
                            key={column.key}
                            title={bareCells ? undefined : cell?.title}
                            style={cell?.style}
                            onMouseEnter={() => setHoveredColKey(column.key)}
                            onMouseLeave={() => setHoveredColKey(null)}
                            className={cn(
                              "relative border-l border-hairline-soft",
                              bareCells
                                ? "p-0"
                                : cn(
                                    valueCell,
                                    widthClass,
                                    isAngled &&
                                      "px-0.5 tracking-tight whitespace-nowrap",
                                  ),
                              cell == null
                                ? emptyCell
                                : cn(heatClass, toneClass),
                              isHoveredCol && cell == null && "bg-fill-1",
                              isSelected &&
                                "ring-2 ring-foreground-strong ring-inset",
                              cell?.className,
                            )}
                          >
                            {marker && <CellMarkerCue marker={marker} />}
                            {display}
                          </td>
                        );
                      }

                      const cellCoord = `${rowIdx}:${colIdx}`;
                      return (
                        <td
                          key={column.key}
                          style={cell?.style}
                          onMouseEnter={() => setHoveredColKey(column.key)}
                          onMouseLeave={() => setHoveredColKey(null)}
                          className={cn(
                            "relative border-l border-hairline-soft p-0",
                            widthClass,
                            cell == null ? emptyCell : cn(heatClass, toneClass),
                            isHoveredCol && "bg-fill-1",
                            isSelected &&
                              "ring-2 ring-foreground-strong ring-inset",
                            cell?.className,
                          )}
                        >
                          <button
                            type="button"
                            data-matrix-cell={cellCoord}
                            tabIndex={activeCoord === cellCoord ? 0 : -1}
                            onFocus={() => setFocusedCoord(cellCoord)}
                            title={cell?.title}
                            aria-label={
                              share !== undefined
                                ? `${share} of ${valueMode === "row-pct" ? "row" : "column"}${cell?.ariaLabel ? `, ${cell.ariaLabel}` : ""}`
                                : cell?.ariaLabel
                            }
                            aria-pressed={isSelected}
                            onClick={() =>
                              onSelect({
                                rowId: row.id,
                                columnKey: column.key,
                              })
                            }
                            className={cn(
                              valueCell,
                              isAngled &&
                                "px-0.5 tracking-tight whitespace-nowrap",
                              "relative block h-full w-full cursor-pointer transition-colors duration-(--brand-motion-fast) hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
                              cell == null && "text-center",
                            )}
                          >
                            {marker && <CellMarkerCue marker={marker} />}
                            {display}
                          </button>
                        </td>
                      );
                    })
                  )}

                  {trailingColumns.map((col) => (
                    <td
                      key={col.key}
                      style={
                        !hasFixedLayout && col.width
                          ? { width: col.width, minWidth: col.width }
                          : undefined
                      }
                      className={cn(
                        "border-l border-border",
                        bareCells
                          ? "p-0"
                          : cn(
                              "px-2 whitespace-nowrap",
                              col.align === "right" &&
                                "text-right font-mono text-xs tabular-nums",
                            ),
                        col.stickyRight && [
                          "sticky z-10",
                          col.stickyRight,
                          surfaceBg,
                          "group-focus-within/row:bg-well/70 group-hover/row:bg-well/70",
                        ],
                        col.cellClassName,
                      )}
                    >
                      {col.cell(row)}
                    </td>
                  ))}
                </tr>
              );
            })}
            {visibleRows.length === 0 && (
              <tr>
                <td
                  colSpan={totalCols}
                  className="py-8 text-center text-sm text-muted-foreground"
                >
                  {emptyMessage}
                </td>
              </tr>
            )}
          </tbody>

          {footer && footer.length > 0 && (
            <tfoot>
              {footer.map((f) => (
                <tr
                  key={f.key}
                  className={f.emphasis === "plain" ? "eyebrow" : footRule}
                >
                  <th
                    scope="row"
                    title={f.labelTitle}
                    className={cn(
                      sticky,
                      "z-10 border-r border-hairline-strong px-3 text-left font-medium",
                      !hasFixedLayout &&
                        "w-(--rm-row-w) max-w-(--rm-row-w) min-w-(--rm-row-w)",
                      density === "compact" ? "py-1.5" : "py-2",
                    )}
                  >
                    {f.label}
                  </th>
                  {leadingColumns.map((col, index) => (
                    <td
                      key={col.key}
                      style={leadingStickyStyle(index, leadingColumns)}
                      className={cn(
                        sticky,
                        valueCell,
                        "z-10 border-r border-border",
                        f.cellClassName,
                      )}
                    >
                      {f.pinnedCell?.(col.key) ?? null}
                    </td>
                  ))}
                  {visibleColumns.map((column, index) => (
                    <td
                      key={column.key}
                      className={cn(
                        valueCell,
                        isAngled &&
                          "w-9.5 min-w-9.5 px-0.5 tracking-tight whitespace-nowrap",
                        "border-l border-hairline-soft",
                        hoveredColKey === column.key && "bg-fill-1",
                        f.cellClassName,
                      )}
                    >
                      {f.cell(column.key, index)}
                    </td>
                  ))}
                  {trailingColumns.map((col) => (
                    <td
                      key={col.key}
                      style={
                        !hasFixedLayout && col.width
                          ? { width: col.width, minWidth: col.width }
                          : undefined
                      }
                      className={cn(
                        valueCell,
                        "border-l border-border",
                        col.stickyRight && [
                          "sticky z-10",
                          col.stickyRight,
                          surfaceBg,
                        ],
                        f.cellClassName,
                      )}
                    >
                      {f.pinnedCell?.(col.key) ?? null}
                    </td>
                  ))}
                </tr>
              ))}
            </tfoot>
          )}
        </Table>
      </div>
    </CellSurfaceProvider>
  );
}
