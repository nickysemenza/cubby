import type { EntityFieldProvenance } from "@cubby/schemas/entity-fields";
import {
  fieldDecisionOf,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import type { ParsedShortcode } from "@cubby/schemas/values/shortcode";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { RowData } from "@tanstack/react-table";
import { flexRender } from "@tanstack/react-table";
import { cn } from "cn";
import {
  type FocusEvent,
  type MouseEvent,
  memo,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { isInspectableFieldProvenance } from "~/entity/fields/field-provenance";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import {
  DEFAULT_DENSE_CELL,
  DenseCellContext,
} from "~/ui/data-ink/stacked-value";
import {
  DesktopCellRail,
  type DesktopFrameCell,
} from "~/ui/data-ink/table/cell-frame";
import {
  type CachedColumnRenderMeta,
  type ColumnRenderCache,
  columnRenderMeta,
} from "~/ui/data-ink/table/column-render-cache";
import { rowLineClasses, RowLinesContext } from "~/ui/data-ink/table/density";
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
} from "~/ui/data-ink/table/row-activity";
import type { CubbyRow as Row } from "~/ui/data-ink/table/table-features";
import type { ColumnExplanation } from "~/ui/data-ink/table/table-meta";
import type { CenterColumnWindow } from "~/ui/data-ink/table/virtual-body";
import { DebugIcon } from "~/ui/icons/debug.gen";
import {
  semanticChangeValue,
  ValueChangeScope,
} from "~/ui/machinery/value-change";
import {
  DENSE_STALE_BADGE_NODE,
  DENSE_WAITING_VALUE_NODE,
} from "~/ui/machinery/value-mark";
import { Button } from "~/ui/primitives/button";
import { DialogTrigger } from "~/ui/primitives/dialog";
import JsonRenderer from "~/ui/primitives/json-renderer";
import {
  TableCell,
  TableRow,
  tableDataCellClassName,
} from "~/ui/primitives/table";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";

import { columnExplanationResolver } from "./column-explanation";
import { RelationFieldWorkbench } from "./relation-field-workbench";

function DebugDialog({
  data,
  trigger,
  title,
}: {
  data: unknown;
  trigger: ReactElement;
  title: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Overlay
      open={open}
      onOpenChange={setOpen}
      title={title}
      size="full"
      trigger={<DialogTrigger render={trigger} />}
    >
      <Panel tone="muted" className="overflow-auto">
        <JsonRenderer input={data} pretty />
      </Panel>
    </Overlay>
  );
}

type DataCell<TItem extends RowData> = ReturnType<
  Row<TItem>["getVisibleCells"]
>[number];

/**
 * Rows sliding under a resting pointer during a fling must not move hover
 * or activity: each change re-rendered rows mid-scroll.
 */
const insideScrollingTable = (element: Element) =>
  element.closest("[data-table-scrolling]") !== null;

type ExplainColumn = (
  row: unknown,
  parsed: ParsedShortcode | null,
) => ColumnExplanation | undefined;

type EntityColumn = {
  tdClassName: string;
  restingCell: DesktopFrameCell;
  touchCell: DesktopFrameCell;
  inspectableProvenance: EntityFieldProvenance | null;
  explain: ExplainColumn;
};

/** Entity lookups per cached column; a shared layout cache resolves once. */
const entityColumns = new WeakMap<CachedColumnRenderMeta, EntityColumn>();

function entityColumn(column: CachedColumnRenderMeta): EntityColumn {
  let resolved = entityColumns.get(column);
  if (!resolved) {
    resolved = {
      tdClassName: tableDataCellClassName(column.tdClassName),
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

/** `FieldValueMark`'s presentation, without a component per table cell. */
function markedValue(
  envelope: ReadableFieldEnvelope | undefined,
  children: ReactNode,
  editor: boolean,
): ReactNode {
  const provenance = envelope
    ? fieldDecisionOf(envelope)?.provenance
    : undefined;
  const inherited = provenance?.kind === "inherited";
  const stale =
    envelope?.result.kind === "cached" && envelope.result.freshness === "stale";
  const missing = envelope?.result.kind === "missing" && !editor;
  if (!inherited && !stale && !missing) return children;

  return (
    <span
      data-slot="derived-value"
      className={cn(
        "inline-flex max-w-full min-w-0 items-center gap-1",
        inherited && "text-muted-foreground",
      )}
    >
      {inherited ? (
        <>
          <span
            className="w-3 shrink-0 text-muted-foreground"
            aria-hidden="true"
          >
            ↳
          </span>
          <span className="sr-only">Inherited, </span>
        </>
      ) : null}
      <span className="min-w-0 truncate">
        {missing ? DENSE_WAITING_VALUE_NODE : children}
      </span>
      {!missing && stale ? DENSE_STALE_BADGE_NODE : null}
    </span>
  );
}

const TOUCH_DENSE_CELL: DesktopFrameCell = {
  linksTo: null,
  floatingRail: "in-flow",
};

type RowCellState = {
  identity: RowIdentity | null;
  cellContentClass: string;
  rowActive: boolean;
  coarsePointer: boolean;
  activity: RowActivityStore;
  railHost: HTMLSpanElement | null;
  railSlotRef: (slot: HTMLSpanElement | null) => (() => void) | undefined;
};

/** One cell as plain elements: rows mount dozens, so no component per cell. */
function renderDesktopCell<TItem extends RowData>(
  cell: DataCell<TItem>,
  column: CachedColumnRenderMeta,
  {
    identity,
    cellContentClass,
    rowActive,
    coarsePointer,
    activity,
    railHost,
    railSlotRef,
  }: RowCellState,
) {
  const record = cell.row.original;
  const parsed = identity?.parsed ?? null;
  const {
    tdClassName,
    restingCell,
    touchCell,
    inspectableProvenance,
    explain,
  } = entityColumn(column);
  const denseCell = column.needsDenseCellProvider
    ? coarsePointer
      ? touchCell
      : rowActive && railHost
        ? { ...restingCell, floatingRail: railHost }
        : restingCell
    : restingCell;
  const loaded = cell.getContext().table.options.meta?.loadedColumns;
  const pending =
    loaded !== undefined &&
    !loaded.has(cell.column.id) &&
    !["identity", "image", "selection"].includes(column.entityColumnRole ?? "");
  const rendered = pending
    ? null
    : flexRender(cell.column.columnDef.cell, cell.getContext());
  const cellKey = tableCellKey(cell.row.id, cell.column.id);
  const activateCellFromPointer = (
    event: PointerEvent<HTMLTableCellElement>,
  ) => {
    if (event.pointerType === "touch" || activity.isCellActive(cellKey)) return;
    if (insideScrollingTable(event.currentTarget)) return;
    if (!railPopupOpen(event.currentTarget)) activity.activateCell(cellKey);
  };
  let body: ReactNode;
  if (pending) {
    body = column.isStructuralColumn ? null : (
      <span
        aria-busy="true"
        className="block h-2 w-2/3 rounded-xs bg-muted"
        data-cell-pending=""
      />
    );
  } else if (column.isStructuralColumn) {
    // Selection and action controls carry no field value, explanation or
    // proposals; avoid `truncate` so wide hover quick actions never clip.
    body = <span className="relative block">{rendered}</span>;
  } else {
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
    const resolution = fieldResolutionFor(
      record,
      explanation?.field ?? cell.column.id,
      explanation?.path,
    );
    // Every rail overlays the active row; a derived value reads muted, and an
    // inherited one keeps its marker visible without hovering.
    const value = markedValue(
      resolution ?? undefined,
      content,
      column.editsValue,
    );
    // The image column's cover already opens the display-image chain; a second
    // ⓘ rail over a row-height thumbnail covered it and the hover preview.
    // A quality score already owns its explanation trigger.
    const hasExplanation =
      explanation &&
      identity &&
      !column.isImageCell &&
      cell.column.id !== "dataQuality";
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
    body = (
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
              <span data-cell-rail="" className="flex shrink-0 items-center">
                {why}
              </span>
            )
          : rowActive && (
              <CellKeyProvider value={cellKey}>
                <DesktopCellRail slotRef={railSlotRef}>{why}</DesktopCellRail>
              </CellKeyProvider>
            )}
      </span>
    );
  }
  return (
    <td
      key={cell.id}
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
      <div
        className={
          column.entityColumnRole === "action"
            ? cn(cellContentClass, "overflow-visible [contain:none]")
            : cellContentClass
        }
      >
        {/* The row provides `rowDenseCell`; only a column with its own
            density metadata provides a cell context. Keep the wrapper shape
            constant across hover/focus so active editors never remount. */}
        {column.needsDenseCellProvider ? (
          <DenseCellContext value={denseCell}>{body}</DenseCellContext>
        ) : (
          body
        )}
      </div>
    </td>
  );
}

/** A field's displayed value for change feedback; null where untracked. */
function trackedFieldValue(
  record: unknown,
  parsed: ParsedShortcode,
  explain: ExplainColumn,
  columnId: string,
): { field: string; value: unknown } | null {
  const explanation = explain(record, parsed);
  const field = explanation?.field ?? columnId;
  const envelope = fieldResolutionFor(record, field, explanation?.path);
  if (envelope?.result.kind === "missing") return null;
  return {
    field,
    value: envelope
      ? fieldValueOf(envelope)
      : typeof record === "object" &&
          record !== null &&
          Object.hasOwn(record, field)
        ? Reflect.get(record, field)
        : undefined,
  };
}

const CHANGE_FLASH_KEYFRAMES: Keyframe[] = [
  { backgroundColor: "var(--brand-info-surface)", offset: 0 },
  { backgroundColor: "var(--brand-info-surface)", offset: 0.75 },
  { backgroundColor: "transparent", offset: 1 },
];

type ValueBaseline = {
  scope: string;
  record: unknown;
  /** Each column's content text at its last observed value change. */
  texts?: Map<string, { field: string; text: string }>;
  /** Flashes still owned by each column's current value. */
  flashes?: Map<string, Animation>;
};

function cellContent(row: HTMLTableRowElement | null, columnId: string) {
  if (!row) return null;
  for (const cell of row.children)
    if (cell instanceof HTMLElement && cell.dataset.columnId === columnId)
      return cell.firstElementChild;
  return null;
}

/**
 * Flashes the cells whose displayed value changed between two versions of
 * one mounted record. Values compare semantically only when a cell's value
 * object changes; a cell's text is read only then.
 */
function flashChangedValues(
  rowElement: HTMLTableRowElement | null,
  columns: readonly CachedColumnRenderMeta[],
  previous: ValueBaseline,
  record: unknown,
  parsed: ParsedShortcode,
): ValueBaseline {
  const texts = new Map<string, { field: string; text: string }>();
  const flashes = new Map<string, Animation>();
  let reducedMotion: boolean | undefined;
  for (const column of columns) {
    if (column.isStructuralColumn) continue;
    const { columnId } = column;
    const { explain } = entityColumn(column);
    const before = trackedFieldValue(
      previous.record,
      parsed,
      explain,
      columnId,
    );
    const after = trackedFieldValue(record, parsed, explain, columnId);
    const seen = previous.texts?.get(columnId);
    if (
      before &&
      after &&
      before.field === after.field &&
      Object.is(before.value, after.value)
    ) {
      if (seen) texts.set(columnId, seen);
      const flash = previous.flashes?.get(columnId);
      if (flash) flashes.set(columnId, flash);
      continue;
    }
    // A value that starts or stops being tracked, or changes field, sets a
    // quiet baseline.
    if (!before || !after || before.field !== after.field) continue;
    const content = cellContent(rowElement, columnId);
    const text = content?.textContent ?? "";
    texts.set(columnId, { field: after.field, text });
    if (
      Object.is(
        semanticChangeValue(before.value),
        semanticChangeValue(after.value),
      ) ||
      (seen?.field === after.field && seen.text === text)
    )
      continue;
    reducedMotion ??=
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) continue;
    const animation = content?.animate?.(CHANGE_FLASH_KEYFRAMES, {
      duration: 2000,
      easing: "ease-out",
    });
    if (animation) flashes.set(columnId, animation);
  }
  // A changed or departed cell's earlier flash ends with its old value.
  if (previous.flashes)
    for (const [columnId, flash] of previous.flashes)
      if (flashes.get(columnId) !== flash) flash.cancel();
  return {
    scope: previous.scope,
    record,
    texts: texts.size > 0 ? texts : undefined,
    flashes: flashes.size > 0 ? flashes : undefined,
  };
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
  /** Virtualizer key; an open cell editor retains the row by it. */
  virtualKey?: string;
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
  /** Double-click: open the row past its peek. */
  onRowOpen?: (row: Row<TItem>) => void;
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
  /** Inclusive painted center-column indices to mount; null mounts all center cells. */
  centerColumnWindow?: CenterColumnWindow | null;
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
  virtualKey,
  rowIndex,
  isSelected,
  isCurrent,
  isDebugEnabled,
  onRowClick,
  onRowOpen,
  onRowHover,
  onRowHoverEnd,
  rowClassName,
  cellClassName,
  height,
  unpaintedColumns,
  columnCache,
  centerColumnWindow,
}: DesktopDataRowProps<TItem>) {
  const activity = useRowActivity(row.id);
  const store = useContext(RowActivityStoreContext);
  const queryClient = useQueryClient();
  const { cellContentClass } = rowLineClasses(useContext(RowLinesContext));
  const record = row.original;
  const identity = rowIdentity(record);
  const coarsePointer = useCoarsePointer();
  const active = activity.active || isCurrent || coarsePointer;
  const [railHost, setRailHost] = useState<HTMLSpanElement | null>(null);
  // One stable slot ref per row: only the active cell mounts a rail, and a
  // departing cell's cleanup never clears its successor's slot.
  const railSlotRef = useCallback((element: HTMLSpanElement | null) => {
    if (!element) return undefined;
    setRailHost(element);
    return () =>
      setRailHost((current) => (current === element ? null : current));
  }, []);
  const rowDenseCell = useMemo<DesktopFrameCell>(
    () =>
      coarsePointer
        ? TOUCH_DENSE_CELL
        : active && railHost
          ? { linksTo: null, floatingRail: railHost }
          : DEFAULT_DENSE_CELL,
    [coarsePointer, active, railHost],
  );
  const cellState: RowCellState = {
    identity,
    cellContentClass,
    rowActive: active,
    coarsePointer,
    activity: store,
    railHost,
    railSlotRef,
  };
  const renderCell = (cell: DataCell<TItem>) =>
    renderDesktopCell(
      cell,
      cellColumn(cell, columnCache, queryClient, cellClassName),
      cellState,
    );
  const painted = (cell: DataCell<TItem>) =>
    !unpaintedColumns?.has(cell.column.id);
  const startCells = row.getStartVisibleCells().filter(painted);
  const allCenterCells = row.getCenterVisibleCells().filter(painted);
  const centerStart = centerColumnWindow
    ? Math.max(0, Math.min(centerColumnWindow.start, allCenterCells.length))
    : 0;
  const centerEnd = centerColumnWindow
    ? Math.max(
        centerStart - 1,
        Math.min(centerColumnWindow.end, allCenterCells.length - 1),
      )
    : allCenterCells.length - 1;
  const hiddenCenterBefore = centerStart;
  const visibleCenterCells =
    hiddenCenterBefore === 0 && centerEnd === allCenterCells.length - 1
      ? allCenterCells
      : allCenterCells.slice(centerStart, centerEnd + 1);
  const hiddenCenterAfter = Math.max(0, allCenterCells.length - 1 - centerEnd);
  const endCells = row.getEndVisibleCells().filter(painted);
  const leadingCells = [...startCells, ...visibleCenterCells];

  // Change feedback: mounting records a baseline and nothing else; a later
  // version of the same record in the same scope flashes its changed cells.
  const scope = useContext(ValueChangeScope);
  const rowElement = useRef<HTMLTableRowElement>(null);
  const valueBaseline = useRef<ValueBaseline | null>(null);
  useEffect(() => {
    const previous = valueBaseline.current;
    if (!previous) {
      valueBaseline.current = { scope, record };
      return;
    }
    const parsed = identity?.parsed;
    const previousParsed = rowIdentity(previous.record)?.parsed;
    if (
      !scope ||
      previous.scope !== scope ||
      !parsed ||
      !previousParsed ||
      previousParsed.type !== parsed.type ||
      previousParsed.shortcode !== parsed.shortcode
    ) {
      if (previous.flashes)
        for (const flash of previous.flashes.values()) flash.cancel();
      valueBaseline.current = { scope, record };
      return;
    }
    valueBaseline.current = flashChangedValues(
      rowElement.current,
      [...leadingCells, ...endCells].map((cell) =>
        cellColumn(cell, columnCache, queryClient, cellClassName),
      ),
      previous,
      record,
      parsed,
    );
    // oxlint-disable-next-line react/exhaustive-deps -- Only a new record version or scope is a change; cells and columns are read from the committed render.
  }, [record, scope]);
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
      ref={rowElement}
      data-row-id={row.id}
      data-cell-row={rowIndex}
      data-virtual-key={virtualKey}
      data-row-nested={row.depth > 0 ? "" : undefined}
      data-row-depth={row.depth > 0 ? Math.min(row.depth, 3) : undefined}
      data-state={isSelected && "selected"}
      onKeyDown={(event) => {
        if (isInteractiveEventTarget(event.target)) return;
        if (
          event.key === "ArrowRight" &&
          row.getCanExpand() &&
          !row.getIsExpanded()
        ) {
          event.preventDefault();
          row.toggleExpanded(true);
        } else if (
          event.key === "ArrowLeft" &&
          row.getCanExpand() &&
          row.getIsExpanded()
        ) {
          event.preventDefault();
          row.toggleExpanded(false);
        }
      }}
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
      onDoubleClick={
        onRowOpen
          ? (event: MouseEvent<HTMLTableRowElement>) => {
              if (isInteractiveEventTarget(event.target)) return;
              if (
                !(event.target instanceof Node) ||
                !event.currentTarget.contains(event.target)
              )
                return;
              onRowOpen(row);
            }
          : undefined
      }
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
        <DenseCellContext value={rowDenseCell}>
          {startCells.map(renderCell)}
          {hiddenCenterBefore > 0 && (
            <td
              colSpan={hiddenCenterBefore}
              aria-hidden="true"
              className="p-0"
            />
          )}
          {visibleCenterCells.map(renderCell)}
          {hiddenCenterAfter > 0 && (
            <td
              colSpan={hiddenCenterAfter}
              aria-hidden="true"
              className="p-0"
            />
          )}
          <TableCell data-spacer aria-hidden className={cellClassName} />
          {endCells.map(renderCell)}
        </DenseCellContext>
        {isDebugEnabled && (
          <TableCell className={cellClassName}>
            <DebugDialog
              data={row.original}
              title={`Debug Data - Row ${row.id}`}
              trigger={
                <Button variant="ghost" size="icon-sm">
                  <DebugIcon className="size-4" />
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
    previous.virtualKey === next.virtualKey &&
    previous.isExpanded === next.isExpanded &&
    previous.isSelected === next.isSelected &&
    previous.isCurrent === next.isCurrent &&
    previous.isDebugEnabled === next.isDebugEnabled &&
    previous.onRowClick === next.onRowClick &&
    previous.onRowOpen === next.onRowOpen &&
    previous.onRowHover === next.onRowHover &&
    previous.onRowHoverEnd === next.onRowHoverEnd &&
    previous.rowClassName === next.rowClassName &&
    previous.cellClassName === next.cellClassName &&
    previous.columnsKey === next.columnsKey &&
    previous.columnCache === next.columnCache &&
    previous.unpaintedColumns === next.unpaintedColumns &&
    Object.is(previous.rowContentVersion, next.rowContentVersion) &&
    previous.height === next.height &&
    previous.rowIndex === next.rowIndex &&
    previous.centerColumnWindow?.start === next.centerColumnWindow?.start &&
    previous.centerColumnWindow?.end === next.centerColumnWindow?.end
  );
}

const memoizedDesktopDataRow = memo(DesktopDataRowInner, rowPropsAreEqual);
export const DesktopDataRow =
  // SAFETY: React.memo preserves DesktopDataRowInner's generic props at this
  // boundary; the comparator compares the complete generic prop set.
  memoizedDesktopDataRow as typeof DesktopDataRowInner;
