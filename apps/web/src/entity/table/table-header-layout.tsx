import type { EntityFieldProvenance } from "@cubby/schemas/entity-fields";
import { DndContext, type DragEndEvent } from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  horizontalListSortingStrategy,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Column, Header, RowData } from "@tanstack/react-table";
import { flexRender } from "@tanstack/react-table";
import { cn } from "cn";
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type TouchEvent,
  useCallback,
  useMemo,
  useRef,
} from "react";

import { EntityIcon } from "~/entity/entities";
import { FieldProvenance } from "~/entity/fields/field-provenance";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import {
  pinnedColumnPosition,
  isLockedColumn,
  moveColumn,
  useColumnLayoutDndProps,
} from "~/ui/data-ink/table/column-layout";
import {
  columnEntityTarget,
  FieldPresentationMark,
} from "~/ui/data-ink/table/column-presentation";
import type {
  cubbyTableFeatures,
  CubbyTable as Table,
} from "~/ui/data-ink/table/table-features";
import { mobileColumnLabel } from "~/ui/data-ink/table/table-meta";
import {
  hasColumnFilterEditor,
  requestColumnFilterEdit,
} from "~/ui/data-ink/table/table-meta";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { DragHandleIcon } from "~/ui/icons/drag-handle.gen";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { HideIcon } from "~/ui/icons/hide.gen";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { MoveUpIcon } from "~/ui/icons/move-up.gen";
import { PinIcon } from "~/ui/icons/pin.gen";
import { RowsIcon } from "~/ui/icons/rows.gen";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { UnpinIcon } from "~/ui/icons/unpin.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { TableHead, TableRow } from "~/ui/primitives/table";

type HeaderStyles = { header: string; sortIcon: string };

type ResizeStartEvent = MouseEvent<HTMLDivElement> | TouchEvent<HTMLDivElement>;

/** Keyboard step in CSS pixels; Shift takes a larger stride. */
const RESIZE_KEY_STEP = 8;
const RESIZE_KEY_STEP_LARGE = 40;

/** The drag guide runs from the header to the pane's visible bottom, not the viewport's. */
function measureResizeGuide(handle: HTMLDivElement) {
  const pane =
    handle.closest('[data-slot="table-pane"]') ?? handle.closest("table");
  if (!pane) return;
  const height =
    pane.getBoundingClientRect().bottom - handle.getBoundingClientRect().top;
  if (height > 0) {
    handle.style.setProperty("--table-pane-height", `${Math.round(height)}px`);
  }
}

/**
 * Thin adapter around v9's native mouse/touch resize handler. With
 * `columnResizeMode: "onEnd"`, the table commits once at gesture end and the
 * table retains that width for the current session.
 *
 * Keyboard: the handle is a focusable vertical separator. ArrowLeft/ArrowRight
 * step the width through `onResizeBy` (Shift for a larger stride) and Home
 * resets it, matching the double-click.
 */
function ColumnResizeHandle({
  onResizeStart,
  onReset,
  onResizeBy,
  size,
  label = "Resize column",
  dragging,
  deltaOffset,
}: {
  dragging: boolean;
  deltaOffset: number;
  onResizeStart: (event: ResizeStartEvent) => void;
  onReset: () => void;
  onResizeBy?: (delta: number, paintedWidth: number) => void;
  size?: number;
  label?: string;
}) {
  // SAFETY: React CSSProperties omits custom properties; this value is a CSS pixel length.
  const style = { "--resize-delta": `${deltaOffset}px` } as CSSProperties;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? RESIZE_KEY_STEP_LARGE : RESIZE_KEY_STEP;
    const painted = Math.round(
      event.currentTarget.parentElement?.getBoundingClientRect().width ?? 0,
    );
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (!onResizeBy) return;
      event.preventDefault();
      event.stopPropagation();
      onResizeBy(event.key === "ArrowRight" ? step : -step, painted);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      onReset();
    }
  };
  return (
    <div
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A focusable separator is the ARIA pattern for a keyboard-resizable splitter; <hr> cannot hold focus or pointer capture.
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={size != null ? Math.round(size) : undefined}
      title={
        onResizeBy
          ? "Drag or use arrow keys to resize · double-click or Home to reset"
          : "Drag to resize · double-click or Home to reset"
      }
      data-dragging={dragging ? "" : undefined}
      className="table-resize-handle absolute top-0 right-0 z-10 h-full w-1.5 cursor-col-resize touch-none select-none focus-visible:outline-none"
      style={style}
      onKeyDown={onKeyDown}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        measureResizeGuide(event.currentTarget);
        onResizeStart(event);
      }}
      onTouchStart={(event) => {
        event.preventDefault();
        event.stopPropagation();
        measureResizeGuide(event.currentTarget);
        onResizeStart(event);
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onReset();
      }}
    />
  );
}

const headerDragModifiers = [restrictToHorizontalAxis];

const sortIcon = (direction: false | "asc" | "desc", styles: HeaderStyles) =>
  direction === "desc" ? (
    <MoveDownIcon className={styles.sortIcon} aria-hidden="true" />
  ) : direction === "asc" ? (
    <MoveUpIcon className={styles.sortIcon} aria-hidden="true" />
  ) : null;

const ariaSort = (direction: false | "asc" | "desc") => {
  if (direction === "asc") return "ascending";
  if (direction === "desc") return "descending";
  return "none";
};

function isStringHeader(value: unknown): value is string {
  return typeof value === "string";
}

function sortableHeaderLabel<TData extends RowData>(
  header: Header<typeof cubbyTableFeatures, TData, unknown>,
) {
  const definition = header.column.columnDef.header;
  return isStringHeader(definition)
    ? definition
    : mobileColumnLabel(header.column);
}

/**
 * A header label on one line, truncated past the column's width with the full
 * label in its title. Column fitting sizes headers to their label, capped.
 */
export function HeaderLabel({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <span data-header-label="" className="block min-w-0 truncate" title={label}>
      {children}
    </span>
  );
}

/** The label a column paints when nothing else competes for it. */
function paintedShort<TData extends RowData>(
  column: Column<typeof cubbyTableFeatures, TData, unknown>,
) {
  const header = column.columnDef.header;
  return (
    column.columnDef.meta?.shortHeader ??
    (typeof header === "string" ? header : undefined)
  );
}

/**
 * What a header paints for its label: the counted entity's icon and "#"
 * when it is the only visible count column (two would read "# #"), else its
 * short label, led by the field's muted attribute icon (the linked entity's
 * when every cell links to one entity). A short label another visible column also paints ("Products" for
 * both a count and a relation) falls back to the full label.
 */
function headerContent<TData extends RowData>(
  header: Header<typeof cubbyTableFeatures, TData, unknown>,
) {
  if (header.isPlaceholder) return null;
  const meta = header.column.columnDef.meta;
  const countOf = meta?.countOf;
  const others = header
    .getContext()
    .table.getVisibleLeafColumns()
    .filter((column) => column.id !== header.column.id);
  const unique =
    countOf !== undefined &&
    others.every((column) => column.columnDef.meta?.countOf === undefined);
  const short = meta?.shortHeader;
  const clashes =
    short !== undefined &&
    others.some((column) => paintedShort(column) === short);
  if (unique)
    return (
      <span data-header-count="" className="inline-flex items-center gap-px">
        <EntityIcon entity={countOf} aria-hidden="true" className="size-3.5" />
        <span aria-hidden="true">#</span>
      </span>
    );
  const label =
    short !== undefined && !clashes
      ? short
      : flexRender(header.column.columnDef.header, header.getContext());
  const entityTarget = columnEntityTarget(meta);
  if (
    meta?.entityColumnRole === "image" ||
    (!entityTarget && !meta?.presentation?.icon)
  )
    return label;
  return (
    <>
      <span
        data-header-icon=""
        data-header-entity={entityTarget ? "" : undefined}
        className="mr-1 inline-flex align-[-2px] text-muted-foreground"
      >
        <FieldPresentationMark meta={meta} />
      </span>
      {label}
    </>
  );
}

/**
 * The column's own menu: sort, filter, group, pin and hide in one place. The
 * caret appears on hover or focus over the header's free edge, so it takes no
 * width at rest. Its filter editor shares the table's filter draft: the
 * toolbar's bar, or a panel beside this header on a table without one.
 */
function HeaderMenu<TData extends RowData>({
  header,
  table,
  label,
  numeric,
}: {
  header: Header<typeof cubbyTableFeatures, TData, unknown>;
  table: Table<TData>;
  label: string;
  numeric: boolean;
}) {
  const column = header.column;
  const meta = table.options.meta;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const canSort = column.getCanSort();
  const sorted = column.getIsSorted();
  const canFilter = column.columnDef.meta?.filterConfig !== undefined;
  const groupChoice = meta?.grouping?.choices.find(
    (choice) => choice.columnId === column.id && !choice.reason,
  );
  const grouped =
    groupChoice !== undefined && meta?.grouping?.active === groupChoice.key;
  const canPin = column.getCanPin() && !isLockedColumn(column);
  const pinned = column.getIsPinned();
  const canHide = column.getCanHide() && !isLockedColumn(column);
  if (!canSort && !canFilter && !groupChoice && !canPin && !canHide)
    return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon-xs"
            aria-label={`${label} column menu`}
            className={cn(
              // In flow once shown, not overlaid: an overlay covered a narrow
              // column's sort target and its label. Until then a 1px
              // absolute box, so the fitted width reserves nothing and the
              // menu stays in the accessibility tree.
              "pointer-events-none absolute size-px shrink-0 overflow-hidden rounded-sm text-muted-foreground opacity-0 hover:text-foreground",
              "group-focus-within/th:pointer-events-auto group-focus-within/th:static group-focus-within/th:size-5 group-focus-within/th:opacity-100",
              "group-hover/th:pointer-events-auto group-hover/th:static group-hover/th:size-5 group-hover/th:opacity-100",
              "data-[popup-open]:pointer-events-auto data-[popup-open]:static data-[popup-open]:size-5 data-[popup-open]:opacity-100",
              "pointer-coarse:pointer-events-auto pointer-coarse:static pointer-coarse:size-5 pointer-coarse:opacity-100",
              numeric && "order-first",
            )}
          />
        }
      >
        <ChevronDownIcon className="size-3" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={numeric ? "start" : "end"}
        className="w-59 [&_[role=menuitem]]:min-h-6.5 [&_[role=menuitem]]:text-sm"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          {canSort && (
            <>
              <DropdownMenuItem
                onClick={() => column.toggleSorting(false, false)}
              >
                <SortAscendingIcon aria-hidden="true" />
                Sort ascending
                {sorted === "asc" && <HeaderMenuCheck />}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => column.toggleSorting(true, false)}
              >
                <SortDescendingIcon aria-hidden="true" />
                Sort descending
                {sorted === "desc" && <HeaderMenuCheck />}
              </DropdownMenuItem>
              {sorted && (
                <DropdownMenuItem onClick={() => column.clearSorting()}>
                  <CloseIcon aria-hidden="true" />
                  Clear sort
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuGroup>
        {canFilter && (
          <ColumnFilterMenuItems
            table={table}
            column={column}
            anchor={() => triggerRef.current?.closest("th") ?? null}
          />
        )}
        {groupChoice && <DropdownMenuSeparator />}
        {groupChoice && (
          <DropdownMenuItem
            onClick={() =>
              meta?.grouping?.onChange(grouped ? null : groupChoice.key)
            }
          >
            <RowsIcon aria-hidden="true" />
            {grouped ? "Ungroup" : `Group by ${groupChoice.label}`}
          </DropdownMenuItem>
        )}
        {(canPin || canHide) && <DropdownMenuSeparator />}
        {canPin && (
          <DropdownMenuItem
            onClick={() =>
              moveColumn(table, {
                kind: "place",
                id: column.id,
                region: pinned ? "center" : "start",
              })
            }
          >
            {pinned ? (
              <UnpinIcon aria-hidden="true" />
            ) : (
              <PinIcon aria-hidden="true" />
            )}
            {pinned ? "Unpin" : "Pin to start"}
          </DropdownMenuItem>
        )}
        {canHide && (
          <DropdownMenuItem onClick={() => column.toggleVisibility(false)}>
            <HideIcon aria-hidden="true" />
            Hide column
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Rendered when the menu opens, after the table's filter editor has
 * subscribed, so a table without one never offers an editor it cannot open.
 */
function ColumnFilterMenuItems<TData extends RowData>({
  table,
  column,
  anchor,
}: {
  table: Table<TData>;
  column: Header<typeof cubbyTableFeatures, TData, unknown>["column"];
  /** The header cell, read at click time. */
  anchor: () => Element | null;
}) {
  const filtered = column.getIsFiltered();
  if (!hasColumnFilterEditor(table) && !filtered) return null;
  return (
    <>
      {hasColumnFilterEditor(table) && (
        <DropdownMenuItem
          onClick={() => requestColumnFilterEdit(table, column.id, anchor())}
        >
          <FilterIcon aria-hidden="true" />
          Filter…
        </DropdownMenuItem>
      )}
      {filtered && (
        <DropdownMenuItem
          onClick={() =>
            table.setColumnFilters((old) =>
              old.filter((filter) => filter.id !== column.id),
            )
          }
        >
          <CloseIcon aria-hidden="true" />
          Clear filter
        </DropdownMenuItem>
      )}
    </>
  );
}

function HeaderMenuCheck() {
  return (
    <CheckIcon
      className="ml-auto size-3.5 text-muted-foreground"
      aria-label="Active"
    />
  );
}

/**
 * The hover arrow and source icon, over the header's free edge while it is
 * hovered or focused: the label's end, or a numeric label's start.
 */
function HeaderHoverChrome({
  provenance,
  sortable,
  numeric,
  styles,
}: {
  provenance: EntityFieldProvenance | null | undefined;
  sortable: boolean;
  numeric: boolean;
  styles: HeaderStyles;
}) {
  if (!provenance && !sortable) return null;
  return (
    <span
      data-header-chrome=""
      // A rail, so a clipped label's spill-over draws it past the label.
      data-cell-rail=""
      className={cn(
        // Pointer-transparent so a click still sorts; the source icon keeps
        // its own pointer for its phrase.
        "pointer-events-none invisible absolute inset-y-0 my-auto flex h-5 items-center gap-1 rounded-sm bg-(--table-header-surface) px-0.5 group-focus-within/th:visible group-hover/th:visible [&_[data-field-provenance]]:pointer-events-auto",
        // Clear of the column menu caret at the same edge.
        numeric ? "left-6" : "right-6",
      )}
    >
      <FieldProvenance compact provenance={provenance} />
      {sortable && (
        <SortIcon
          className={cn(styles.sortIcon, "opacity-60")}
          aria-hidden="true"
        />
      )}
    </span>
  );
}

function HeaderTitle<TData extends RowData>({
  header,
  table,
  styles,
  headerLabel,
  numeric,
  sortDirection,
}: {
  header: Header<typeof cubbyTableFeatures, TData, unknown>;
  table: Table<TData>;
  styles: HeaderStyles;
  headerLabel: string;
  numeric: boolean;
  sortDirection: false | "asc" | "desc";
}) {
  return (
    <span
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1",
        // Numeric labels end flush with their right-aligned values; the sort
        // arrow leads instead of pushing the label off that edge.
        numeric && "flex-row-reverse",
      )}
    >
      <HeaderLabel label={headerLabel}>
        {header.column.id === "select" ? (
          <table.Subscribe source={table.atoms.rowSelection}>
            {() => headerContent(header)}
          </table.Subscribe>
        ) : (
          headerContent(header)
        )}
      </HeaderLabel>
      {header.column.getIsFiltered() && (
        <FilterIcon
          data-header-filtered=""
          className="size-3 shrink-0 text-info"
          aria-label="Filtered"
        />
      )}
      {sortIcon(sortDirection, styles)}
      {sortDirection && table.state.sorting.length > 1 && (
        <span className="text-2xs text-muted-foreground tabular-nums">
          {header.column.getSortIndex() + 1}
        </span>
      )}
    </span>
  );
}

/**
 * First-paint header cell emitted during SSR and the initial hydration pass
 * while the document is inert. Renders identical visible geometry, labels,
 * active filter marks and sort arrows, deferring invisible hover-only controls
 * (reorder grip, provenance/sort rail, column menu, resize handle, DnD hooks)
 * until hydration completes.
 */
function StaticHeader<TData extends RowData>({
  header,
  table,
  styles,
}: {
  header: Header<typeof cubbyTableFeatures, TData, unknown>;
  table: Table<TData>;
  styles: HeaderStyles;
}) {
  const sortDirection = header.column.getIsSorted();
  const numeric = header.column.columnDef.meta?.numeric ?? false;
  const { pinned, boundary, inset } = pinnedColumnPosition(
    table,
    header.column,
  );
  const headerLabel = sortableHeaderLabel(header);

  return (
    <TableHead
      data-column-id={header.column.id}
      colSpan={header.colSpan}
      aria-sort={ariaSort(sortDirection)}
      data-sorted={sortDirection || undefined}
      data-pinned={pinned || undefined}
      className={cn(
        "group/th relative",
        styles.header,
        numeric && "text-right",
        header.column.columnDef.meta?.className,
        "font-sans",
        sortDirection && "bg-muted/50",
        pinned && "sticky z-40 bg-card",
        boundary,
      )}
      style={inset}
    >
      <div className="flex min-w-0 items-center">
        <span
          className={cn(
            "inline-flex h-(--control-height-xs) min-w-0 flex-1 items-center gap-1",
            numeric ? "justify-end" : "justify-start",
          )}
        >
          <HeaderTitle
            header={header}
            table={table}
            styles={styles}
            headerLabel={headerLabel}
            numeric={numeric}
            sortDirection={sortDirection}
          />
        </span>
      </div>
    </TableHead>
  );
}

function SortableHeader<TData extends RowData>({
  header,
  table,
  styles,
}: {
  header: Header<typeof cubbyTableFeatures, TData, unknown>;
  table: Table<TData>;
  styles: HeaderStyles;
}) {
  const locked = isLockedColumn(header.column);
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: header.column.id, disabled: locked });
  const sortDirection = header.column.getIsSorted();
  const canSort = header.column.getCanSort();
  const numeric = header.column.columnDef.meta?.numeric ?? false;
  const { pinned, boundary, inset } = pinnedColumnPosition(
    table,
    header.column,
  );
  const provenance = header.column.columnDef.meta?.provenance;
  const headerLabel = sortableHeaderLabel(header);

  // The label holds one line and truncates, so a long label no longer sets its
  // column's width. Only a sorted column's arrow takes width; the hover arrow
  // and the source icon overlay the header's free edge while it is hovered or
  // focused, so the column is as narrow as its label or values.
  const title = (
    <HeaderTitle
      header={header}
      table={table}
      styles={styles}
      headerLabel={headerLabel}
      numeric={numeric}
      sortDirection={sortDirection}
    />
  );
  const hoverChrome = (
    <HeaderHoverChrome
      provenance={provenance}
      sortable={canSort && !sortDirection}
      numeric={numeric}
      styles={styles}
    />
  );

  return (
    <TableHead
      ref={setNodeRef}
      key={header.id}
      data-column-id={header.column.id}
      colSpan={header.colSpan}
      aria-sort={ariaSort(sortDirection)}
      data-sorted={sortDirection || undefined}
      data-pinned={pinned || undefined}
      className={cn(
        "group/th relative has-[[data-popup-open]]:bg-muted",
        styles.header,
        numeric && "text-right",
        header.column.columnDef.meta?.className,
        // meta.className styles the column's cells (e.g. mono for codes);
        // headers keep one typeface across the row.
        "font-sans",
        sortDirection && "bg-muted/50",
        pinned && "sticky z-40 bg-card",
        boundary,
        !locked &&
          "cursor-grab active:cursor-grabbing pointer-coarse:cursor-auto",
        isDragging && "z-50 opacity-70",
      )}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        ...inset,
      }}
    >
      {/* The whole header drags; the sensors' pointer distance keeps a click a
          sort. Keyboard and touch dragging stay on the grip, the activator. */}
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- A pointer-only drag surface; the grip below is the keyboard activator. */}
      <div
        className="flex min-w-0 items-center"
        onMouseDown={(event) => {
          if (!locked) listeners?.onMouseDown?.(event);
        }}
      >
        {!locked && (
          // Overlays the leading padding instead of taking layout width, so
          // header labels start on the same x as their cells' values. Above
          // a numeric header's leading menu caret, which shares that edge.
          <Button
            ref={setActivatorNodeRef}
            variant="ghost"
            size="icon-sm"
            aria-label={`Reorder ${headerLabel} column`}
            className="absolute inset-y-0 left-0 z-10 my-auto h-5 w-2 shrink-0 cursor-grab touch-none rounded-none px-0 text-muted-foreground opacity-0 transition-opacity group-focus-within/th:opacity-100 group-hover/th:opacity-100 active:cursor-grabbing pointer-coarse:opacity-100"
            {...attributes}
            {...listeners}
          >
            <DragHandleIcon className="size-3" />
          </Button>
        )}
        {canSort ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Sort by ${headerLabel}`}
            className={cn(
              "group -mx-1 h-(--control-height-xs) min-w-0 flex-1 cursor-[inherit] gap-1 px-1 py-0 font-[inherit] text-[length:inherit] tracking-[inherit] select-none hover:bg-muted/60 hover:text-foreground",
              numeric ? "justify-end" : "justify-start",
            )}
            onClick={header.column.getToggleSortingHandler()}
          >
            {title}
          </Button>
        ) : (
          <span className="inline-flex min-w-0 flex-1 items-center">
            {title}
          </span>
        )}
        {hoverChrome}
        <HeaderMenu
          header={header}
          table={table}
          label={headerLabel}
          numeric={numeric}
        />
      </div>
      {header.column.getCanResize() && (
        <table.Subscribe
          source={table.atoms.columnResizing}
          selector={(resize) =>
            resize.isResizingColumn === header.column.id
              ? (resize.deltaOffset ?? 0)
              : null
          }
        >
          {(deltaOffset) => (
            <ColumnResizeHandle
              dragging={deltaOffset !== null}
              deltaOffset={deltaOffset ?? 0}
              size={header.column.getSize()}
              label={headerLabel}
              onResizeStart={(event) => {
                // A flexible column paints wider than its configured size (it
                // shares pane slack). Seed the painted width first so the drag
                // starts from what the person sees instead of snapping narrower.
                const painted = Math.round(
                  event.currentTarget.parentElement?.getBoundingClientRect()
                    .width ?? 0,
                );
                if (painted > 0 && painted !== header.column.getSize()) {
                  table.setColumnSizing((sizing) => ({
                    ...sizing,
                    [header.column.id]: painted,
                  }));
                }
                header.getResizeHandler()(event);
              }}
              onResizeBy={(delta, paintedWidth) => {
                const base =
                  paintedWidth > 0 ? paintedWidth : header.column.getSize();
                const min = header.column.columnDef.minSize ?? 48;
                const max = header.column.columnDef.maxSize ?? 960;
                const next = Math.min(
                  max,
                  Math.max(min, Math.round(base + delta)),
                );
                table.setColumnSizing((sizing) => ({
                  ...sizing,
                  [header.column.id]: next,
                }));
              }}
              onReset={() => header.column.resetSize()}
            />
          )}
        </table.Subscribe>
      )}
    </TableHead>
  );
}

function TableHeaderLayout<TData extends RowData>({
  table,
  unpaintedColumns,
  styles,
  isDebugEnabled,
}: {
  table: Table<TData>;
  /** Visible columns the grid leaves out: empty, or stated by section headers. */
  unpaintedColumns?: ReadonlySet<string>;
  styles: HeaderStyles;
  isDebugEnabled: boolean;
}) {
  const hydrated = useHydrated();
  const dndProps = useColumnLayoutDndProps("column position");
  // Header drags stay inside their pin region; the customizer moves columns
  // between regions. Declared groups stay whole: with no band painted, a drag
  // across a group's edge carries the group rather than silently doing nothing.
  const onDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (!over) return;
      const id = String(active.id);
      const target = String(over.id);
      const sameGroup =
        table.getColumn(id)?.columnDef.meta?.columnGroup ===
        table.getColumn(target)?.columnDef.meta?.columnGroup;
      moveColumn(table, {
        kind: sameGroup ? "reorder" : "reorder-group",
        id,
        over: target,
      });
    },
    [table],
  );

  const start = table.getStartHeaderGroups();
  const center = table.getCenterHeaderGroups();
  const end = table.getEndHeaderGroups();
  const depth = Math.max(start.length, center.length, end.length);
  const painted = (column: { id: string }) => !unpaintedColumns?.has(column.id);

  const visibleColumns = table.getVisibleLeafColumns();
  const items = useMemo(
    () =>
      visibleColumns
        .filter((column) => !unpaintedColumns?.has(column.id))
        .map((column) => column.id),
    [visibleColumns, unpaintedColumns],
  );

  const headerRows = Array.from({ length: depth }, (_, index) => {
    const leading = [
      ...(start[index]?.headers ?? []),
      ...(center[index]?.headers ?? []),
    ];
    const trailing = end[index]?.headers ?? [];
    const renderHeader = (header: (typeof leading)[number]) =>
      hydrated ? (
        <SortableHeader
          key={header.id}
          header={header}
          table={table}
          styles={styles}
        />
      ) : (
        <StaticHeader
          key={header.id}
          header={header}
          table={table}
          styles={styles}
        />
      );
    return (
      <TableRow
        // Column changes must not remount an open filter menu.
        key={`header-level-${index}`}
        className="border-b border-border/50"
      >
        {leading.filter((header) => painted(header.column)).map(renderHeader)}
        {/* The spacer sits before the end-pinned columns so row actions
            stay at the table's right edge instead of floating mid-row
            ahead of an empty gutter. */}
        <TableHead
          data-spacer
          aria-hidden
          scope={undefined}
          className={cn(styles.header, "px-0")}
        />
        {trailing.filter((header) => painted(header.column)).map(renderHeader)}
        {isDebugEnabled && (
          <TableHead className={styles.header}>Debug</TableHead>
        )}
      </TableRow>
    );
  });

  if (!hydrated) return <>{headerRows}</>;

  return (
    <DndContext
      {...dndProps}
      modifiers={headerDragModifiers}
      onDragEnd={onDragEnd}
    >
      <SortableContext items={items} strategy={horizontalListSortingStrategy}>
        {headerRows}
      </SortableContext>
    </DndContext>
  );
}

export default TableHeaderLayout;
