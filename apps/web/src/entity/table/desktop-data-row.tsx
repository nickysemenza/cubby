import type { EntityFieldProvenance } from "@cubby/schemas/entity-fields";
import type { ParsedShortcode } from "@cubby/shared";
import { BugIcon } from "@phosphor-icons/react/dist/csr/Bug";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { RowData } from "@tanstack/react-table";
import { flexRender } from "@tanstack/react-table";
import { cn } from "cn";
import {
  type FocusEvent,
  type MouseEvent,
  memo,
  type PointerEvent,
  useContext,
  useState,
} from "react";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { isInspectableFieldProvenance } from "~/entity/fields/field-provenance";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { ProposalCount } from "~/entity/suggestions/proposal-counts";
import { FieldRecordValue } from "~/ui/derived/record-value";
import { Button } from "~/ui/primitives/button";
import { TableCell, TableRow, tableCellClassName } from "~/ui/primitives/table";
import { DenseCellContext } from "~/ui/values/stacked-value";

import {
  DesktopCellRail,
  type DesktopFrameCell,
} from "../../ui/data-table/cell-frame";
import {
  type CachedColumnRenderMeta,
  type ColumnRenderCache,
  columnRenderMeta,
} from "../../ui/data-table/column-render-cache";
import { DebugDialog } from "../../ui/data-table/debug-dialog";
import { rowLineClasses, RowLinesContext } from "../../ui/data-table/density";
import {
  CellKeyProvider,
  railPopupOpen,
  RowActiveProvider,
  RowActivityStoreContext,
  rowIdentity,
  type RowActivityStore,
  type RowIdentity,
  tableCellKey,
  useCoarsePointer,
  useRowActivity,
} from "../../ui/data-table/row-activity";
import type { CubbyRow as Row } from "../../ui/data-table/table-features";
import type { ColumnExplanation } from "../../ui/data-table/table-meta";
import { columnExplanationResolver } from "./column-explanation";
import { RelationFieldWorkbench } from "./relation-field-workbench";

type DataCell<TItem extends RowData> = ReturnType<
  Row<TItem>["getVisibleCells"]
>[number];

/**
 * Rows sliding under a resting pointer during a fling must not move hover
 * or activity: each change re-rendered rows mid-scroll.
 */
const insideScrollingTable = (element: Element) =>
  element.closest("[data-table-scrolling]") !== null;

type EntityColumn = {
  tdClassName: string;
  restingCell: DesktopFrameCell;
  touchCell: DesktopFrameCell;
  inspectableProvenance: EntityFieldProvenance | null;
  explain: (
    row: unknown,
    parsed: ParsedShortcode | null,
  ) => ColumnExplanation | undefined;
};

/** Entity lookups per cached column; a shared layout cache resolves once. */
const entityColumns = new WeakMap<CachedColumnRenderMeta, EntityColumn>();

function entityColumn(column: CachedColumnRenderMeta): EntityColumn {
  let resolved = entityColumns.get(column);
  if (!resolved) {
    resolved = {
      tdClassName: tableCellClassName(column.tdClassName),
      restingCell: { ...column.denseCell, floatingRail: null },
      touchCell: { ...column.denseCell, floatingRail: "in-flow" },
      inspectableProvenance: isInspectableFieldProvenance(column.provenance)
        ? column.provenance
        : null,
      explain: columnExplanationResolver(
        column.queryClient,
        column.explanation,
        column.columnId,
      ),
    };
    entityColumns.set(column, resolved);
  }
  return resolved;
}

function DesktopDataCell<TItem extends RowData>({
  cell,
  column,
  identity,
  cellContentClass,
  rowActive,
  coarsePointer,
  activity,
}: {
  cell: DataCell<TItem>;
  column: CachedColumnRenderMeta;
  identity: RowIdentity | null;
  cellContentClass: string;
  rowActive: boolean;
  coarsePointer: boolean;
  activity: RowActivityStore;
}) {
  const record = cell.row.original;
  const parsed = identity?.parsed ?? null;
  const {
    tdClassName,
    restingCell,
    touchCell,
    inspectableProvenance,
    explain,
  } = entityColumn(column);
  const [railHost, setRailHost] = useState<HTMLSpanElement | null>(null);
  const denseCell = coarsePointer
    ? touchCell
    : rowActive && railHost
      ? { ...restingCell, floatingRail: railHost }
      : restingCell;
  const rendered = flexRender(cell.column.columnDef.cell, cell.getContext());
  const content =
    inspectableProvenance && parsed ? (
      <RelationFieldWorkbench
        sourceEntity={parsed.type}
        sourceId={parsed.shortcode}
        provenance={inspectableProvenance}
        summary={rendered}
      />
    ) : (
      rendered
    );
  const explanation = explain(record, parsed);
  const field = explanation?.field ?? cell.column.id;
  const resolution = fieldResolutionFor(record, field, explanation?.path);
  // Every rail overlays the active row; a derived value reads muted, and an
  // inherited one keeps its marker visible without hovering.
  const value = (
    <FieldRecordValue record={record} field={field} resolution={resolution}>
      {content}
    </FieldRecordValue>
  );
  // The image column's cover already opens the display-image chain; a second
  // ⓘ rail over a row-height thumbnail covered it and the hover preview.
  const hasExplanation = explanation && identity && !column.isImageCell;
  const why =
    rowActive && hasExplanation ? (
      <WhyValue
        entity={explanation.entity}
        id={identity.id}
        field={explanation.field}
        label={explanation.label}
        surface="list"
        resolution={resolution}
      />
    ) : null;
  const cellKey = tableCellKey(cell.row.id, cell.column.id);
  const activateCellFromPointer = (
    event: PointerEvent<HTMLTableCellElement>,
  ) => {
    if (event.pointerType === "touch" || activity.isCellActive(cellKey)) return;
    if (insideScrollingTable(event.currentTarget)) return;
    if (!railPopupOpen(event.currentTarget)) activity.activateCell(cellKey);
  };
  return (
    // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- The cell renderer supplies its content and its column header names the field.
    <td
      data-slot="table-cell"
      data-column-id={cell.column.id}
      data-entity-column-role={column.entityColumnRole}
      // The explanation rail belongs to the cell being worked in, not the
      // whole row: 20 ⓘ marks across a hovered row read as noise. Moves
      // count too: a cell entered while a rail popup held activity takes it
      // once the pointer stirs after the popup closes.
      onPointerEnter={activateCellFromPointer}
      onPointerMove={activateCellFromPointer}
      onFocus={() => activity.activateCell(cellKey)}
      className={tdClassName}
      style={column.inset}
    >
      <div className={cellContentClass}>
        <DenseCellContext value={denseCell}>
          <ProposalCount record={record} field={cell.column.id}>
            <span
              className={
                coarsePointer && why
                  ? "relative flex min-w-0 items-center gap-0.5"
                  : "relative block min-w-0 truncate"
              }
            >
              {coarsePointer && why ? (
                <span data-cell-value="" className="min-w-0 flex-1 truncate">
                  {value}
                </span>
              ) : (
                value
              )}
              {coarsePointer
                ? why && (
                    <span
                      data-cell-rail=""
                      className="flex shrink-0 items-center"
                    >
                      {why}
                    </span>
                  )
                : rowActive && (
                    <CellKeyProvider value={cellKey}>
                      <DesktopCellRail slotRef={setRailHost}>
                        {why}
                      </DesktopCellRail>
                    </CellKeyProvider>
                  )}
            </span>
          </ProposalCount>
        </DenseCellContext>
      </div>
    </td>
  );
}

/** A caller without a layout cache derives each cell's column on render. */
function cellColumn<TItem extends RowData>(
  cell: DataCell<TItem>,
  columnCache: ColumnRenderCache | undefined,
  queryClient: QueryClient,
  cellClassName: string,
): CachedColumnRenderMeta {
  return (
    columnCache?.get(cell.column.id) ??
    columnRenderMeta(
      cell.getContext().table,
      queryClient,
      cellClassName,
      cell.column,
    )
  );
}

interface DesktopDataRowProps<TItem extends RowData> {
  row: Row<TItem>;
  /** Flat index of this row within the controller's `rows` array. */
  rowIndex: number;
  isSelected: boolean;
  /** Current record shown by a desktop inspector; independent of bulk selection. */
  isCurrent: boolean;
  /**
   * Snapshot of `row.getIsExpanded()` taken at parent render time (same
   * pattern as `isSelected`). Exists purely for the memo compare — calling
   * `getIsExpanded()` inside `rowPropsAreEqual` is useless because it's a live
   * read of CURRENT table state, so previous vs next always match.
   */
  isExpanded: boolean;
  isDebugEnabled: boolean;
  onRowClick?: (row: Row<TItem>) => void;
  onRowHover?: (row: Row<TItem>) => void;
  onRowHoverEnd?: (row: Row<TItem>) => void;
  rowClassName: string;
  cellClassName: string;
  columnsKey: string;
  /** Visible columns the grid leaves out. */
  unpaintedColumns?: ReadonlySet<string>;
  /**
   * Column-static cell rendering for the current layout, from
   * `buildColumnRenderCache`; without it each cell derives its column.
   */
  columnCache?: ColumnRenderCache;
  /** External cell-render state snapshot; see useTableConfig. */
  rowContentVersion?: unknown;
  height?: string;
}

/** Keyboard focus is `:focus-visible`; a pointer click on a control is not. */
function isKeyboardFocus(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  try {
    return target.matches(":focus-visible");
  } catch {
    return false;
  }
}

function isInteractiveEventTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(
      "a, button, input, select, textarea, [role=button], [role=link], [role=checkbox]",
    ) !== null
  );
}

function DesktopDataRowInner<TItem extends RowData>({
  row,
  rowIndex,
  isSelected,
  isCurrent,
  isDebugEnabled,
  onRowClick,
  onRowHover,
  onRowHoverEnd,
  rowClassName,
  cellClassName,
  height,
  unpaintedColumns,
  columnCache,
}: DesktopDataRowProps<TItem>) {
  const activity = useRowActivity(row.id);
  const store = useContext(RowActivityStoreContext);
  const queryClient = useQueryClient();
  const { cellContentClass } = rowLineClasses(useContext(RowLinesContext));
  const identity = rowIdentity(row.original);
  const coarsePointer = useCoarsePointer();
  const active = activity.active || isCurrent || coarsePointer;
  const renderCell = (cell: DataCell<TItem>) => (
    <DesktopDataCell
      key={cell.id}
      cell={cell}
      column={cellColumn(cell, columnCache, queryClient, cellClassName)}
      identity={identity}
      cellContentClass={cellContentClass}
      activity={store}
      rowActive={active}
      coarsePointer={coarsePointer}
    />
  );
  const handleRowClick = onRowClick
    ? (e: MouseEvent<HTMLTableRowElement>) => {
        if (isInteractiveEventTarget(e.target)) return;
        // React bubbles a portaled popover's clicks (an explanation's
        // disclosure) through the row that opened it; they are not row clicks.
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target))
          return;
        if (
          // Catalogs can declare an identity-styled column without a record
          // identity link; their existing whole-row action stays available.
          e.currentTarget.querySelector("[data-record-identity-link]") &&
          (!(e.target instanceof Element) ||
            !e.target.closest('td[data-entity-column-role="identity"]'))
        )
          return;
        onRowClick(row);
      }
    : undefined;

  return (
    <TableRow
      data-cell-row={rowIndex}
      data-row-nested={row.depth > 0 ? "" : undefined}
      data-state={isSelected && "selected"}
      // Inspection is independent of batch selection.
      data-current={isCurrent ? "true" : undefined}
      aria-current={isCurrent ? "true" : undefined}
      className={cn(
        rowClassName,
        "table-record-row",
        // The keyboard outruns motion: J/K never retargets a color transition.
        "transition-none",
        onRowClick && "cursor-pointer",
      )}
      onClick={handleRowClick}
      onClickCapture={(event) => {
        if (
          !onRowClick ||
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        if (!(event.target instanceof Element)) return;
        const link = event.target.closest("[data-record-identity-link] a");
        if (!link || !event.currentTarget.contains(link)) return;
        event.preventDefault();
        // A drag-to-copy gesture on the name must not open another surface.
        if (event.detail > 0 && window.getSelection()?.isCollapsed === false)
          return;
        event.stopPropagation();
        onRowClick(row);
      }}
      onPointerEnter={(event: PointerEvent<HTMLTableRowElement>) => {
        if (event.pointerType === "touch") return;
        if (insideScrollingTable(event.currentTarget)) return;
        if (!railPopupOpen(event.currentTarget)) activity.activate();
        if (onRowHover && !isInteractiveEventTarget(event.target))
          onRowHover(row);
      }}
      onPointerMove={(event: PointerEvent<HTMLTableRowElement>) => {
        if (event.pointerType === "touch" || activity.active) return;
        if (insideScrollingTable(event.currentTarget)) return;
        if (!railPopupOpen(event.currentTarget)) activity.activate();
      }}
      onPointerLeave={(event: PointerEvent<HTMLTableRowElement>) => {
        if (event.pointerType === "touch") return;
        onRowHoverEnd?.(row);
      }}
      onFocus={(event) => {
        if (
          isInteractiveEventTarget(event.target) &&
          !isKeyboardFocus(event.target)
        )
          return;
        // The row, a selected cell, or a keyboard-focused control activates
        // the row, so Tab users reach its rail controls. A pointer-focused
        // control does not: flipping activity at mousedown remounted the
        // selection checkbox before mouseup, so the click never toggled;
        // pointer users activate on hover first.
        activity.activate();
        onRowHover?.(row);
      }}
      onBlur={(event: FocusEvent<HTMLTableRowElement>) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        onRowHoverEnd?.(row);
      }}
      style={height ? { height } : undefined}
    >
      <RowActiveProvider value={active}>
        {[...row.getStartVisibleCells(), ...row.getCenterVisibleCells()]
          .filter((cell) => !unpaintedColumns?.has(cell.column.id))
          .map(renderCell)}
        <TableCell data-spacer aria-hidden className={cellClassName} />
        {row.getEndVisibleCells().map(renderCell)}
        {isDebugEnabled && (
          <TableCell className={cellClassName}>
            <DebugDialog
              data={row.original}
              title={`Debug Data - Row ${row.id}`}
              trigger={
                <Button variant="ghost" size="icon-sm">
                  <BugIcon className="size-4" />
                  <span className="sr-only">Debug row data</span>
                </Button>
              }
            />
          </TableCell>
        )}
      </RowActiveProvider>
    </TableRow>
  );
}

function rowPropsAreEqual<TItem extends RowData>(
  previous: DesktopDataRowProps<TItem>,
  next: DesktopDataRowProps<TItem>,
): boolean {
  return (
    previous.row.original === next.row.original &&
    // Always-equal (false===false) for non-tree tables, so this is inert there;
    // required so a toggled parent's chevron re-renders when its expanded state
    // flips (row.original is unchanged by an expand/collapse). Compares the
    // render-time snapshot prop — see the isExpanded doc comment.
    previous.isExpanded === next.isExpanded &&
    previous.isSelected === next.isSelected &&
    previous.isCurrent === next.isCurrent &&
    previous.isDebugEnabled === next.isDebugEnabled &&
    previous.onRowClick === next.onRowClick &&
    previous.onRowHover === next.onRowHover &&
    previous.onRowHoverEnd === next.onRowHoverEnd &&
    previous.rowClassName === next.rowClassName &&
    previous.cellClassName === next.cellClassName &&
    previous.columnsKey === next.columnsKey &&
    previous.columnCache === next.columnCache &&
    previous.unpaintedColumns === next.unpaintedColumns &&
    Object.is(previous.rowContentVersion, next.rowContentVersion) &&
    previous.height === next.height &&
    previous.rowIndex === next.rowIndex
  );
}

const memoizedDesktopDataRow = memo(DesktopDataRowInner, rowPropsAreEqual);
export const DesktopDataRow =
  // SAFETY: React.memo preserves DesktopDataRowInner's generic props at this
  // boundary; the comparator compares the complete generic prop set.
  memoizedDesktopDataRow as typeof DesktopDataRowInner;
