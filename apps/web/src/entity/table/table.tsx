import type { Entity } from "@cubby/schemas/entity";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";

import "../../ui/data-table/table.css";
import { ListIcon } from "@phosphor-icons/react/dist/csr/List";
import { ListDashesIcon } from "@phosphor-icons/react/dist/csr/ListDashes";
import type { CellSelectionState, RowData } from "@tanstack/react-table";
import { flexRender } from "@tanstack/react-table";
import type { VirtualItem } from "@tanstack/react-virtual";
import { cn } from "cn";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { entities, EntityIcon, isBrowserRoutedEntity } from "~/entity/entities";
import { usePageIdentity, usePageWorkbenchTarget } from "~/entity/page/page";
import type { QueryTiming } from "~/lib/query-timing";
import { CellEditorRetentionContext } from "~/ui/data-table/cell-editor-retention";
import { ColumnMarkContext } from "~/ui/data-table/column-presentation";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-table/static-table";
import {
  HeaderRowCue,
  RecordTableCue,
  TableColumnCue,
} from "~/ui/data-table/table-column-cue";
import { TABLE_SPILL_CELLS } from "~/ui/data-table/use-cell-spill";
import { ValueChangeScope } from "~/ui/derived/value-change";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { QueryRefreshStatus } from "~/ui/feedback/query-refresh-status";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "~/ui/primitives/dropdown-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { CurrencyValue } from "~/ui/values/currency-value";

import type { BulkActionPreview } from "../../ui/data-table/bulk-actions.types";
import {
  additiveForRecord,
  tableMoneyTotals,
} from "../../ui/data-table/bulk/table-money";
import { CellSelectionContext } from "../../ui/data-table/cell-selection-context";
import { isNarrowTable } from "../../ui/data-table/column-kind-widths";
import {
  columnOffsetValue,
  columnWidthValue,
  pinnedColumnWidthVariables,
  spacerWidthValue,
} from "../../ui/data-table/column-layout";
import { DataTablePagination } from "../../ui/data-table/data-table-pagination";
import { type RowLines, RowLinesContext } from "../../ui/data-table/density";
import {
  createRowActivityStore,
  RowActivityStoreContext,
} from "../../ui/data-table/row-activity";
import {
  SectionHeader,
  type SectionColumnTotal,
} from "../../ui/data-table/section-header";
import { collectTableEntityMediaRefs } from "../../ui/data-table/table-entity-media";
import type {
  CubbyTable as ITable,
  CubbyRow as Row,
} from "../../ui/data-table/table-features";
import { isUnpaged } from "../../ui/data-table/table-features";
import { useDataTableController } from "../../ui/data-table/use-data-table-controller";
import type {
  GroupColumnTotal,
  GroupConfig,
} from "../../ui/data-table/use-grouped-list";
import {
  SidePanelLayout,
  TableRowStepContext,
} from "../../ui/overlays/side-panel";
import { TreeStatusRow } from "../../ui/tree/tree-status-row";
import {
  type EntityActionsEntry,
  EntityActionsProvider,
  useEntityActions,
} from "../actions/entity-actions";
import { EntityDisplayImagesProvider } from "../entity-media/entity-display-images";
import type { InfiniteScrollControls } from "../hooks/use-infinite-table-list";
import {
  serverTreeBatchOf,
  serverTreeStatusOf,
} from "../hooks/use-server-tree-children";
import type { BatchCommand } from "./batch-command";
import { BatchRow } from "./batch-row";
import { DataTableToolbar } from "./data-table-toolbar";
import { DesktopDataRow as DataRow } from "./desktop-data-row";
import { TableEmptyState } from "./entity-empty-states";
import { HeaderFilterEditor } from "./ledger-filters";
import { useListQuery } from "./list-query-context";
import { MobileListScreen } from "./mobile-list-screen";
import { useRowContextMenu } from "./row-context-menu";
import { TableFooterBar } from "./table-footer-bar";
import TableHeaderLayout from "./table-header-layout";

type DesktopPaneStyle = React.CSSProperties & {
  "--row-accent"?: string;
};

const tableChromeVariant = (embedded: boolean): "page" | "embedded" =>
  embedded ? "embedded" : "page";

function showMobileViewOptions({
  embedded,
  showColumnMenu,
  externalToolbar,
}: {
  embedded: boolean;
  showColumnMenu: boolean;
  externalToolbar: boolean;
}): boolean {
  return embedded ? showColumnMenu : externalToolbar;
}

function desktopPaneStyle({
  embedded,
  paneMaxHeight,
  entity,
}: {
  embedded: boolean;
  paneMaxHeight: number | null;
  entity?: Entity;
}): DesktopPaneStyle {
  const style: DesktopPaneStyle = {};
  // Match the virtualizer's initial estimate so the first layout cannot mount
  // the whole page and request more rows before the pane is measured.
  const height =
    embedded || paneMaxHeight === null ? "60vh" : `${paneMaxHeight}px`;
  style.maxHeight = height;
  // A page list fills its pane, so the footer holds the viewport's bottom edge
  // however few rows there are.
  if (!embedded) style.height = height;
  if (entity && isBrowserRoutedEntity(entity)) {
    style["--row-accent"] = entities[entity].color.accent;
  }
  return style;
}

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

export interface RTableProps<TItem extends RowData> {
  table: ITable<TItem>;
  /** Print every filtered/sorted loaded row through StaticTable, without virtual gaps. */
  printable?: boolean;
  /** Slot for additional toolbar content like summaries (e.g., "Value: $5,845.91") */
  additionalToolbarContent?: ReactNode;
  /** Primary actions for the toolbar (e.g., "Create New" button) */
  actions?: ReactNode;
  /** Responsive top-level inspector toggle; omitted by embedded/specialist tables. */
  inspectorToggle?: ReactNode;
  isLoading?: boolean;
  error?: unknown;
  ariaLabel?: string;
  timing?: QueryTiming;
  /** Entity type for mobile card navigation - when provided, cards become clickable */
  entity?: Entity;
  /**
   * The entity each row is *about*, when that differs from `entity` — an
   * inventory entry is about its product. Constant per table: only which
   * record varies per row, and the column's `subject` resolver says which.
   * Declaring it here is what publishes that entity's actions to the rows.
   */
  subjectEntity?: Entity;
  /**
   * The entity's resolved actions, published by whichever hook owns the bar's
   * actions so both halves come from one instance. Omit and `RTable` resolves
   * its own — the fallback that keeps a table which wires nothing from having
   * a silently empty row menu.
   */
  rowActions?: EntityActionsEntry;
  actionDialogs?: ReactNode;
  /** Canonical mobile destination for rows whose entity type varies by row. */
  getMobileDetailsHref?: (item: TItem) => string | undefined;
  /**
   * Why these rows show no image column. Only rows that are not records take
   * one (usage tallies, aggregates, nutrients); a table of records adds
   * `createImageColumn`, with `imageRef` when its rows are about a record.
   */
  withoutImages?: string;
  /** Suppress implicit entity links when cards use a specialist row interaction. */
  disableMobileDetailsHref?: boolean;
  /** Full-width content below a mobile card's compact identity line. */
  renderMobileRowFooter?: (item: TItem) => ReactNode;
  /** Callback when a row is clicked in either the desktop table or mobile card. */
  onRowClick?: (row: Row<TItem>) => void;
  /**
   * Record presently shown in the desktop inspector. This intentionally stays
   * separate from TanStack's row selection, which drives bulk actions.
   */
  currentRowId?: string;
  /** Callback when a row is hovered (desktop) — used to prefetch row data */
  onRowHover?: (row: Row<TItem>) => void;
  /** Cancels an uncommitted row-preview intent. */
  onRowHoverEnd?: (row: Row<TItem>) => void;
  /** A page list's totals and status, in the always-visible footer. */
  footerContent?: ReactNode;
  /** Bulk action bar (rendered in toolbar when rows are selected) */
  bulkActionBar?: ReactNode;
  /**
   * The list's bulk verbs, listed disabled in the page-mode `Actions ▾` menu
   * while nothing is selected, so they are discoverable at rest.
   */
  bulkActionPreview?: readonly BulkActionPreview[];
  /** Infinite scroll controls — when provided, mobile hides pagination and auto-loads more */
  infiniteScroll?: InfiniteScrollControls;
  /** Pull-to-refresh controls for mobile list rendering */
  refreshControls?: {
    onRefresh: () => Promise<void>;
    isRefreshing: boolean;
  };
  /** The active Group by choice and its server sections (mobile + desktop). */
  groupConfig?: GroupConfig;
  /**
   * Full-width content beneath each row in `openIds` (desktop), measured
   * rather than held to the row height: inline evidence a person compares
   * across several open rows.
   */
  rowDetail?: {
    openIds: ReadonlySet<string>;
    render: (row: Row<TItem>) => ReactNode;
  };
  /** A server tree's nested/flat switch. */
  nestToggle?: NestToggle;
  /** A server tree's batch-row commands, each sent to every active member. */
  batchCommands?: readonly BatchCommand[];
  /**
   * Single rows, or the title over the entity's declared secondary line.
   * Embedded tables are always single.
   */
  rowLines?: RowLines;
  /**
   * Extra per-row classes (desktop). Must be a pure function of `row.original`
   * so memoized rows stay stable — e.g. tint estimated rows. Returns undefined
   * for the default styling.
   */
  getRowClassName?: (row: Row<TItem>) => string | undefined;
  /**
   * Vertical alignment of cell content (desktop). Defaults to `"middle"`. Use
   * `"top"` for grids with multi-line cells (e.g. an ingredient name stacked
   * over its raw line) so single-value cells align to the row's headline value
   * instead of floating at its centre.
   */
  verticalAlign?: "top" | "middle";
  /**
   * Table is nested inside a detail-page section rather than owning the page.
   * Drops the page-level sticky chrome (toolbar / column header / pagination
   * bar), saved views, and page-size controls, which otherwise compete with
   * the section's own tools. Hides the toolbar and pager entirely when they
   * would hold no embedded controls or useful navigation.
   */
  embedded?: boolean;
  /**
   * Keep the column-visibility menu (and therefore the toolbar) on an
   * `embedded` table. Opt-in: it only earns its row of chrome when the table
   * actually carries optional columns, which is the difference between "the
   * View menu holds nothing" and "these columns are unreachable without it".
   * Ignored when not embedded — the full toolbar already shows the menu.
   */
  showColumnMenu?: boolean;
  /**
   * A page workbench owns its query tier outside the bordered table pane.
   * Embedded/detail tables keep compact internal chrome. `none` renders no
   * toolbar at all: the caller's section header owns the create/open-all
   * verbs and the table is a plain scoped grid (detail relation sections).
   */
  toolbarMode?: "auto" | "external" | "internal" | "none";
  /**
   * Replaces the entity empty state when there are no rows.
   *
   * The stock state is page-level copy that invites creating one of these
   * ("Nothing on the shelves yet" + an Add Product button) — right for a list
   * page, wrong for an embedded section whose emptiness is about a
   * relationship ("no products bought from this vendor"). Callers that own
   * their own search/scope also own the honest wording, so this always wins
   * when provided.
   */
  emptyState?: ReactNode;
  /** Expense-ledger-only desktop selection count/sum/average status. */
  showCellSelectionStats?: boolean;
  /**
   * Wide-desktop companion pane for a current record. Page workbenches may use
   * it; embedded relationship ledgers retain their existing standalone shape.
   */
  desktopInspector?: ReactNode;
  /** Server-side facet counts for the table's filter controls. */
  filterOptionHints?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  /** Table-owned row inspector, docked at xl and presented in a sheet below. */
  inspector?: {
    content: ReactNode;
    title: string;
    onClose: () => void;
  };
}

function TableInspectorLayout({
  inspector,
  children,
}: {
  inspector?: RTableProps<object>["inspector"];
  children: ReactNode;
}) {
  if (!inspector) return children;
  return (
    <SidePanelLayout
      panel={inspector.content}
      title={inspector.title}
      onClose={inspector.onClose}
    >
      {children}
    </SidePanelLayout>
  );
}

function TablePrintView<TItem extends RowData>({
  table,
  ariaLabel,
  rowDetail,
}: Pick<RTableProps<TItem>, "table" | "ariaLabel" | "rowDetail">) {
  const columns = table.getVisibleLeafColumns();
  // This is the complete loaded row model, not a promise to fetch server pages.
  const rows = table
    .getPrePaginatedRowModel()
    .rows.flatMap((row) => [
      { row, detail: false },
      ...(rowDetail?.openIds.has(row.id) ? [{ row, detail: true }] : []),
    ]);
  return (
    <StaticTable
      aria-label={ariaLabel}
      containerClassName="hidden print:block print:overflow-visible"
      className="table-auto"
      rows={rows}
      rowKey={({ row, detail }) => `${row.id}:${detail ? "detail" : "record"}`}
      columns={columns.map<StaticTableColumn<(typeof rows)[number]>>(
        (column, index) => ({
          id: column.id,
          header:
            typeof column.columnDef.header === "string"
              ? column.columnDef.header
              : column.id,
          cellProps: ({ detail }) =>
            detail ? (index === 0 ? { colSpan: columns.length } : null) : {},
          cell: ({ row, detail }) => {
            if (detail) return rowDetail?.render(row);
            const cell = row
              .getVisibleCells()
              .find((cell) => cell.column.id === column.id);
            return cell
              ? flexRender(column.columnDef.cell, cell.getContext())
              : null;
          },
        }),
      )}
    />
  );
}

/** Page state belongs beside the scroll pane, rather than in its wide table. */
function TableStatus<TItem extends RowData>({
  table,
  entity,
  isLoading,
  hydrated,
  error,
  rows,
  emptyState,
  refreshControls,
}: Pick<
  RTableProps<TItem>,
  "table" | "entity" | "isLoading" | "error" | "emptyState" | "refreshControls"
> & {
  hydrated: boolean;
  rows: readonly Row<TItem>[];
}): ReactNode {
  if (isLoading || !hydrated) return <QueryRefreshStatus />;
  if (error) {
    return rows.length > 0 ? (
      <QueryRefreshStatus error={error} onRetry={refreshControls?.onRefresh} />
    ) : (
      <ErrorDisplay error={error} onRetry={refreshControls?.onRefresh} />
    );
  }
  if (rows.length)
    return <QueryRefreshStatus isRefreshing={refreshControls?.isRefreshing} />;
  if (emptyState) return emptyState;

  return <TableEmptyState entity={entity} table={table} />;
}

function DesktopTableToolbar<TItem extends RowData>({
  table,
  entity,
  filterOptionHints,
  inspectorToggle,
  additionalToolbarContent,
  nestToggle,
  actions,
  bulkActionBar,
  bulkActionPreview,
  externalToolbar,
  isTransitioning,
  embedded,
  showColumnMenu,
}: Pick<
  RTableProps<TItem>,
  | "table"
  | "entity"
  | "filterOptionHints"
  | "inspectorToggle"
  | "additionalToolbarContent"
  | "nestToggle"
  | "actions"
  | "bulkActionBar"
  | "bulkActionPreview"
  | "embedded"
  | "showColumnMenu"
> & {
  externalToolbar: boolean;
  isTransitioning: boolean;
}) {
  // `additionalToolbarContent` is a live status readout (a ledger's running
  // total, cell-selection stats) — it stays visible inline in the query tier
  // at both densities, never folded into a menu a caller would have to open
  // to read it. Only the interactive `inspectorToggle`/nested-list toggle
  // move into the page-mode `Actions ▾` menu; embedded keeps them inline too.
  const switches = presentationSwitches(nestToggle);
  const groupToggle = embedded
    ? switches.map((toggle) => (
        <PresentationToggle key={toggle.id} toggle={toggle} />
      ))
    : null;
  const inlineExtras = (
    <div className="flex flex-wrap items-center gap-2">
      {embedded && inspectorToggle}
      {additionalToolbarContent}
      {groupToggle}
    </div>
  );
  const actionsMenuExtra = !embedded && (
    <>
      {inspectorToggle && (
        <div className="flex flex-wrap items-center gap-1 px-1 py-1">
          {inspectorToggle}
        </div>
      )}
      {switches.map((toggle) => (
        <PresentationToggleMenuItem key={toggle.id} toggle={toggle} />
      ))}
      {bulkActionPreview && bulkActionPreview.length > 0 && (
        <DropdownMenuGroup>
          <DropdownMenuLabel>Select rows to</DropdownMenuLabel>
          {bulkActionPreview.map((action) => (
            <DropdownMenuItem key={action.id} disabled>
              {action.icon}
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      )}
    </>
  );

  return (
    <DataTableToolbar
      table={table}
      entity={entity}
      filterOptionHints={filterOptionHints}
      additionalContent={inlineExtras}
      actionsMenuExtra={actionsMenuExtra || undefined}
      actions={actions}
      bulkActionBar={bulkActionBar}
      showViewOptions={!embedded || showColumnMenu}
      portalWorkbenchUtilities={externalToolbar}
      workbenchUtilityViewport="desktop"
      isTransitioning={isTransitioning}
      variant={embedded ? "embedded" : "page"}
      className={embedded ? "px-2 py-1" : "px-4 py-1"}
    />
  );
}

/** A server tree's nested/flat switch (`list.tree.toggle`). */
export interface NestToggle {
  nested: boolean;
  onNestedChange: (nested: boolean) => void;
}

/** A list presentation that is either on (nested) or flat. */
interface PresentationSwitch {
  id: "nested";
  /** The Actions-menu label. */
  label: string;
  /** The inline button's label while flat. */
  showLabel: string;
  active: boolean;
  onChange: (active: boolean) => void;
}

function presentationSwitches(
  nestToggle: NestToggle | undefined,
): PresentationSwitch[] {
  return nestToggle
    ? [
        {
          id: "nested",
          label: "Nested",
          showLabel: "Show nested list",
          active: nestToggle.nested,
          onChange: nestToggle.onNestedChange,
        },
      ]
    : [];
}

function PresentationToggle({ toggle }: { toggle: PresentationSwitch }) {
  return (
    <Button
      variant="ghost"
      size="icon-lg"
      className="shrink-0"
      onClick={() => toggle.onChange(!toggle.active)}
      aria-label={toggle.active ? "Show flat list" : toggle.showLabel}
    >
      {toggle.active ? (
        <ListIcon className="size-4" />
      ) : (
        <ListDashesIcon className="size-4" />
      )}
    </Button>
  );
}

/** The page-mode `Actions ▾` menu's equivalent of {@link PresentationToggle}. */
function PresentationToggleMenuItem({
  toggle,
}: {
  toggle: PresentationSwitch;
}) {
  return (
    <DropdownMenuItem
      onClick={() => toggle.onChange(!toggle.active)}
      aria-label={toggle.active ? "Show flat list" : toggle.showLabel}
    >
      <CheckIcon className={toggle.active ? "opacity-100" : "opacity-0"} />
      {toggle.label}
    </DropdownMenuItem>
  );
}

/**
 * Keeps footer geometry in the same coordinate system as the pinned headers.
 * A loaded currency projection admits the footer. Existing server aggregates
 * retain their full-set totals; other money columns sum the loaded rows.
 */
/**
 * An embedded table's ruled totals row: the row count under the identity and
 * a sum under each money column additive for the record the table sits on.
 * A single row needs no footer.
 */
function PinnedTableFooter<TItem extends RowData>({
  table,
  unpaintedColumns,
}: {
  table: ITable<TItem>;
  unpaintedColumns: ReadonlySet<string>;
}) {
  const count =
    table.options.meta?.serverTotals?.totalCount ??
    table.getFilteredRowModel().rows.length;
  if (count < 2) return null;
  const startGroups = table.getStartFooterGroups();
  const centerGroups = table.getCenterFooterGroups();
  const endGroups = table.getEndFooterGroups();
  const footerGroups = Array.from(
    {
      length: Math.max(
        startGroups.length,
        centerGroups.length,
        endGroups.length,
      ),
    },
    (_, index) => ({
      id: `footer-${index}`,
      leading: [
        ...(startGroups[index]?.headers ?? []),
        ...(centerGroups[index]?.headers ?? []),
      ].filter((header) => !unpaintedColumns.has(header.column.id)),
      trailing: (endGroups[index]?.headers ?? []).filter(
        (header) => !unpaintedColumns.has(header.column.id),
      ),
    }),
  );
  return (
    <TableFooter className="border-t border-hairline-strong bg-card text-sm font-semibold">
      {footerGroups.map((group) => (
        <TableRow key={group.id} className="hover:bg-card">
          {group.leading.map((header) => (
            <PinnedFooterCell key={header.id} header={header} table={table} />
          ))}
          <TableCell data-spacer aria-hidden />
          {group.trailing.map((header) => (
            <PinnedFooterCell key={header.id} header={header} table={table} />
          ))}
        </TableRow>
      ))}
    </TableFooter>
  );
}

function PinnedFooterCell<TItem extends RowData>({
  header,
  table,
}: {
  header: ReturnType<
    ITable<TItem>["getStartFooterGroups"]
  >[number]["headers"][number];
  table: ITable<TItem>;
}) {
  const pinned = header.column.getIsPinned();
  const pinnedColumns =
    pinned === "start"
      ? table.getStartVisibleLeafColumns()
      : pinned === "end"
        ? table.getEndVisibleLeafColumns()
        : [];
  const index = pinnedColumns.findIndex(
    (column) => column.id === header.column.id,
  );
  const boundaryClass =
    pinned === "start" && index === pinnedColumns.length - 1
      ? "table-pinned-boundary-start"
      : pinned === "end" && index === 0
        ? "table-pinned-boundary-end"
        : undefined;
  const inset =
    pinned === "start"
      ? {
          insetInlineStart: columnOffsetValue(
            pinnedColumns,
            header.column.id,
            "start",
          ),
        }
      : pinned === "end"
        ? {
            insetInlineEnd: columnOffsetValue(
              pinnedColumns,
              header.column.id,
              "end",
            ),
          }
        : {};
  const loaded = table.getFilteredRowModel().rows;
  const additive = additiveForRecord(header.column);
  const money = additive
    ? tableMoneyTotals([header.column], loaded)[0]
    : undefined;
  const serverTotal = additive
    ? table.options.meta?.serverTotals?.sums?.[header.column.id]
    : undefined;
  const total = serverTotal ?? money?.value;
  const identity =
    header.column.columnDef.meta?.entityColumnRole === "identity";
  const population = table.options.meta?.serverTotals?.totalCount;
  const count = population ?? loaded.length;
  const footer =
    money && total !== undefined ? (
      <CurrencyValue value={total} interactive={false} />
    ) : identity ? (
      <span className="font-normal text-muted-foreground">
        {count} {population === undefined ? "loaded rows" : "rows"}
      </span>
    ) : (
      flexRender(header.column.columnDef.footer, header.getContext())
    );
  return (
    <TableCell
      data-column-id={header.column.id}
      colSpan={header.colSpan}
      className={cn(
        "h-(--table-row-height) border-t border-hairline-strong px-2 py-0",
        header.column.columnDef.meta?.className,
        // Totals end on their figures' edge.
        (header.column.columnDef.meta?.numeric || money) && "text-right",
        pinned && "sticky z-20 bg-card",
        boundaryClass,
      )}
      style={inset}
    >
      {header.isPlaceholder ? null : footer}
    </TableCell>
  );
}

type RowSelectionProjection = { focused: boolean; version: string };

/**
 * A row subscribes only to the ranges that cover it. The string version keeps
 * DataRow memoization honest when a column operation changes without moving
 * focus, while avoiding whole-table selection subscriptions during scrolling.
 */
function projectRowSelection<TItem extends RowData>(
  rows: readonly Row<TItem>[],
  rowId: string,
  rowIndex: number,
): (ranges: CellSelectionState) => RowSelectionProjection {
  return (ranges) => ({
    focused: ranges.at(-1)?.focusRowId === rowId,
    version: ranges
      .filter((range) => {
        const anchor = rows.findIndex((row) => row.id === range.anchorRowId);
        const focus = rows.findIndex((row) => row.id === range.focusRowId);
        return (
          anchor >= 0 &&
          focus >= 0 &&
          rowIndex >= Math.min(anchor, focus) &&
          rowIndex <= Math.max(anchor, focus)
        );
      })
      .map(
        (range) =>
          `${range.anchorColumnId}:${range.focusColumnId}:${range.operation ?? "include"}`,
      )
      .join("|"),
  });
}

function VirtualSelectionRow<TItem extends RowData>({
  table,
  rows,
  row,
  rowIndex,
  height,
  currentRowId,
  isDebugEnabled,
  onRowClick,
  onRowHover,
  onRowHoverEnd,
  suppressCellRowClick,
  rowClassName,
  cellClassName,
  columnsKey,
  rowContentVersion,
  unpaintedColumns,
  virtualKey,
  retainVirtualRow,
}: {
  virtualKey: string;
  retainVirtualRow: (key: string) => () => void;
  unpaintedColumns: ReadonlySet<string>;
  table: ITable<TItem>;
  rows: readonly Row<TItem>[];
  row: Row<TItem>;
  rowIndex: number;
  height: string;
  currentRowId?: string;
  isDebugEnabled: boolean;
  onRowClick?: (row: Row<TItem>) => void;
  onRowHover?: (row: Row<TItem>) => void;
  onRowHoverEnd?: (row: Row<TItem>) => void;
  suppressCellRowClick: boolean;
  rowClassName?: (row: Row<TItem>) => string | undefined;
  cellClassName: string;
  columnsKey: string;
  rowContentVersion: unknown;
}) {
  const retainRow = useCallback(
    () => retainVirtualRow(virtualKey),
    [retainVirtualRow, virtualKey],
  );
  const selectionProjection = projectRowSelection(rows, row.id, rowIndex);
  const classes = cn(rowClassName?.(row));
  return (
    <CellEditorRetentionContext value={retainRow}>
      <table.Subscribe
        source={table.atoms.cellSelection!}
        selector={selectionProjection}
      >
        {(selection) => (
          <table.Subscribe
            source={table.atoms.rowSelection!}
            selector={(selected) => selected[row.id] === true}
          >
            {(isSelected) => (
              <DataRow
                row={row}
                rowIndex={rowIndex}
                isSelected={isSelected}
                isCurrent={currentRowId === row.id}
                isExpanded={row.getIsExpanded()}
                isFocused={selection.focused}
                isDebugEnabled={isDebugEnabled}
                onRowClick={onRowClick}
                onRowHover={onRowHover}
                onRowHoverEnd={onRowHoverEnd}
                suppressCellRowClick={suppressCellRowClick}
                rowClassName={classes}
                cellClassName={cellClassName}
                columnsKey={columnsKey}
                unpaintedColumns={unpaintedColumns}
                rowContentVersion={rowContentVersion}
                selectionVersion={selection.version}
                height={height}
              />
            )}
          </table.Subscribe>
        )}
      </table.Subscribe>
    </CellEditorRetentionContext>
  );
}

/**
 * Publishes the table's entity actions so its actions column can reach them,
 * and mounts their dialogs.
 *
 * Here rather than at each call site because a surface that forgot the provider
 * got no error — its row menu just silently omitted every declared action, and
 * that is exactly how the product-detail kit tables ended up without
 * "Add to inventory". Every table already tells `RTable` its entity, so no
 * table has to remember anything.
 *
 * Split into its own component and keyed on `entity` by the caller:
 * `useEntityActions` runs one hook per matching definition, so the entity has
 * to be constant for an instance.
 */
function TableWithEntityActions({
  entity,
  children,
}: {
  entity: Entity;
  children: () => ReactNode;
}) {
  const { rowMenuItems, rowQuickAction, dialogs } = useEntityActions(entity);
  // Read through a ref, the same way `useListBulkActions` publishes its own:
  // `rowMenuItems` is a fresh closure every render (it reads the current
  // handles), so memoizing the value on it would churn the context and
  // re-render every actions cell, while memoizing without it would capture a
  // stale closure and freeze the dialogs a menu item opens.
  const latestRowActions = useRef({ rowMenuItems, rowQuickAction });
  latestRowActions.current = { rowMenuItems, rowQuickAction };
  const rowActions = useMemo<EntityActionsEntry>(
    () => ({
      entity,
      rowMenuItems: (row) => latestRowActions.current.rowMenuItems(row),
      rowQuickAction: (row) => latestRowActions.current.rowQuickAction(row),
    }),
    [entity],
  );
  return (
    <EntityActionsProvider value={rowActions}>
      {children()}
      {dialogs}
    </EntityActionsProvider>
  );
}

function renderColumnMark(entity: Entity, className: string) {
  return (
    <EntityIcon entity={entity} aria-hidden="true" className={className} />
  );
}

export default function RTable<TItem extends RowData>(
  props: RTableProps<TItem>,
) {
  const { entity, subjectEntity, rowActions, actionDialogs } = props;
  const table = props.table;
  const filterWarnings = useRef(new Set<string>());
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    // Inspect a bounded loaded sample only when data or choice declarations change.
    const rows = table.getCoreRowModel().flatRows.slice(0, 100);
    for (const column of table.getAllLeafColumns()) {
      const config = column.columnDef.meta?.filterConfig;
      if (
        config?.filterType !== "multiselect" ||
        config.options === undefined ||
        config.onActivate ||
        config.onSearchChange ||
        config.records ||
        config.referenceEntity ||
        config.isLoading ||
        config.freeText ||
        !column.accessorFn ||
        filterWarnings.current.has(column.id)
      )
        continue;
      const choices = new Set(
        config.options.flatMap(({ value, label }) => [value, label]),
      );
      const missing = rows.some((row) => {
        const value = row.getValue(column.id);
        return (Array.isArray(value) ? value : [value]).some(
          (item) =>
            typeof item === "string" && item !== "" && !choices.has(item),
        );
      });
      if (missing) {
        filterWarnings.current.add(column.id);
        console.warn(
          `RTable column ${column.id} displays a value absent from its multiselect choices.`,
        );
      }
    }
  }, [table, table.options.data, table.options.columns]);
  if (
    import.meta.env.DEV &&
    props.withoutImages === undefined &&
    !props.table
      .getAllLeafColumns()
      .some((column) => column.columnDef.meta?.entityColumnRole === "image")
  )
    throw new Error(
      `${props.ariaLabel ?? entity ?? "This table"} has no image column: add createImageColumn, or pass withoutImages with why its rows are not records.`,
    );
  let content = (
    <>
      {props.printable ? (
        <>
          <div className="print:hidden">
            <RTableInner {...props} />
          </div>
          <TablePrintView
            table={props.table}
            ariaLabel={props.ariaLabel}
            rowDetail={props.rowDetail}
          />
        </>
      ) : (
        <RTableInner {...props} />
      )}
      {actionDialogs}
    </>
  );
  if (rowActions) {
    const inner = content;
    content = (
      <EntityActionsProvider value={rowActions}>{inner}</EntityActionsProvider>
    );
  }
  // Nested, not merged in one call: each entity needs its own hook instance,
  // and the provider merges what it finds above it.
  if (subjectEntity && subjectEntity !== entity) {
    const inner = content;
    content = (
      <TableWithEntityActions key={subjectEntity} entity={subjectEntity}>
        {() => inner}
      </TableWithEntityActions>
    );
  }
  // Only when nobody published: resolving a second instance for an entity a
  // surface already resolved would give the bar's actions and their dialogs
  // different state.
  if (entity && !rowActions) {
    const inner = content;
    content = (
      <TableWithEntityActions key={entity} entity={entity}>
        {() => inner}
      </TableWithEntityActions>
    );
  }
  const state = table.state;
  const scope = JSON.stringify([
    entity,
    table.options.meta?.valueChangeScope,
    state.columnFilters,
  ]);
  return (
    <ValueChangeScope.Provider value={scope}>
      <ColumnMarkContext value={renderColumnMark}>{content}</ColumnMarkContext>
    </ValueChangeScope.Provider>
  );
}

function DesktopTableView<TItem extends RowData>({
  table,
  isLoading,
  error,
  controller,
  entity,
  embedded = false,
  desktopInspector,
  rowInspectorOpen,
  externalToolbar,
  desktopToolbar,
  showToolbar,
  infiniteScroll,
  showPagination,
  showCellSelectionStats,
  timing,
  ariaLabel,
  cellSelectionEnabled,
  statusContent,
  hasStatusContent,
  tableBody,
  footerContent,
  rowContextMenu,
}: Pick<
  RTableProps<TItem>,
  | "table"
  | "isLoading"
  | "error"
  | "entity"
  | "embedded"
  | "desktopInspector"
  | "infiniteScroll"
  | "showCellSelectionStats"
  | "timing"
  | "ariaLabel"
  | "footerContent"
> & {
  rowContextMenu: ReturnType<typeof useRowContextMenu<TItem>>;
  controller: ReturnType<typeof useDataTableController<TItem>>;
  externalToolbar: boolean;
  desktopToolbar: ReactNode;
  showToolbar: boolean;
  showPagination: boolean;
  cellSelectionEnabled: boolean;
  statusContent: ReactNode;
  hasStatusContent: boolean;
  tableBody: ReactNode;
  rowInspectorOpen: boolean;
}) {
  const {
    cellSelectionContainerProps,
    unpaintedColumns,
    columnSizeVars,
    isDebugEnabled,
    isTransitioning,
    isMobile,
    paneWrapperRef,
    paneMaxHeight,
    rows,
    scrollRestorationId,
    styles,
    tableContainerRef,
    tableContainerWidth,
  } = controller;
  const declaresTotals = useListQuery(entity)?.declaresTotals ?? false;
  if (isMobile) return null;

  const paneStyle = desktopPaneStyle({
    embedded,
    paneMaxHeight,
    entity,
  });
  const showPager = !infiniteScroll && showPagination;
  // A page list always carries its footer; an embedded table only when it has
  // something to say, so a short relation table spends no row on chrome.
  const showFooter = !embedded || showPager || showCellSelectionStats;
  const noun =
    entity && isBrowserRoutedEntity(entity)
      ? {
          singular: entities[entity].label.toLowerCase(),
          plural: entities[entity].pluralLabel.toLowerCase(),
        }
      : { singular: "record", plural: "records" };
  const renderColumn = (column: { id: string }) =>
    unpaintedColumns.has(column.id) ? null : (
      <col key={column.id} style={{ width: columnWidthValue(column.id) }} />
    );

  return (
    <>
      {externalToolbar && desktopToolbar ? (
        <div className="hidden shrink-0 border-b border-hairline-soft bg-card md:block [&:empty]:hidden">
          {desktopToolbar}
        </div>
      ) : null}
      <CellSelectionContext.Provider value={cellSelectionEnabled}>
        <div
          ref={paneWrapperRef}
          data-slot="table-pane"
          className={cn(
            // Inline-size containment: however wide its columns, the table
            // scrolls inside this pane and never widens a parent track.
            "relative hidden flex-col [contain:inline-size] md:flex",
            !embedded && "border-r border-b border-[var(--border)]",
            // The inspector hook only docks a panel where the presentation is
            // "dock"; the pane reserves its width whenever one is present.
            desktopInspector && !embedded && "pr-(--side-panel-width)",
          )}
          style={paneStyle}
        >
          {showToolbar && !externalToolbar ? (
            <div className="shrink-0 border-b border-hairline-soft bg-card">
              {desktopToolbar}
            </div>
          ) : null}
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- This labeled, focusable scroll region owns grid keyboard navigation. */}
          <section
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The keyboard-navigable grid and horizontal scroll pane must be directly focusable.
            tabIndex={0}
            ref={tableContainerRef}
            data-scroll-restoration-id={scrollRestorationId}
            data-spill-root={TABLE_SPILL_CELLS}
            // Cells that step down on a narrow pane (the title's kind tag)
            // read this instead of measuring.
            data-table-narrow={
              isNarrowTable(tableContainerWidth) ? "" : undefined
            }
            aria-label={`${ariaLabel} keyboard navigation`}
            className="min-h-0 flex-1 overflow-auto bg-card outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-[cell-dragging]:select-none"
            {...cellSelectionContainerProps}
            onContextMenu={rowContextMenu.onContextMenu}
            onKeyDown={(event) => {
              // An open inspector owns Escape; resetting a selected grid cell
              // here would prevent the shared panel's close handler from seeing it.
              if (rowInspectorOpen && event.key === "Escape") return;
              cellSelectionContainerProps.onKeyDown?.(event);
            }}
          >
            <HeaderRowCue>
              {embedded ? (
                <RecordTableCue table={table} />
              ) : (
                <TableColumnCue table={table} />
              )}
            </HeaderRowCue>
            <Table
              aria-label={ariaLabel}
              aria-busy={isTransitioning || isLoading}
              className={styles.table}
              containerClassName="overflow-visible"
              style={pinnedColumnWidthVariables(
                table.getStartVisibleLeafColumns(),
                table.getEndVisibleLeafColumns(),
                columnSizeVars,
              )}
            >
              {/* Match painted header, record and footer cells: start/center,
                  spacer, end, debug, with unpainted columns omitted. */}
              <colgroup style={columnSizeVars}>
                {table.getStartVisibleLeafColumns().map(renderColumn)}
                {table.getCenterVisibleLeafColumns().map(renderColumn)}
                <col style={{ width: spacerWidthValue }} />
                {table.getEndVisibleLeafColumns().map(renderColumn)}
                {isDebugEnabled && <col />}
              </colgroup>
              <TableHeader className="sticky top-0 z-30 border-b border-border bg-card [&_tr]:border-b-0">
                <TableHeaderLayout
                  table={table}
                  unpaintedColumns={unpaintedColumns}
                  styles={styles}
                  isDebugEnabled={isDebugEnabled}
                />
              </TableHeader>
              <TableBody
                inert={isTransitioning ? true : undefined}
                aria-disabled={isTransitioning || undefined}
                className={cn(
                  "transition-opacity duration-(--brand-motion-fast) ease-cozy",
                  // Delayed so a fast sort or filter never flickers.
                  isTransitioning && "opacity-55 delay-120",
                )}
              >
                {tableBody}
              </TableBody>
              {embedded && (
                <PinnedTableFooter
                  table={table}
                  unpaintedColumns={unpaintedColumns}
                />
              )}
            </Table>
            {hasStatusContent ? (
              <div className="sticky left-0 flex min-h-24 w-full items-center justify-center overflow-hidden px-2 py-4">
                {statusContent}
              </div>
            ) : null}
          </section>
          {showFooter ? (
            <TableFooterBar
              table={table}
              loadedRows={rows.length}
              hasMore={infiniteScroll?.hasNextPage ?? false}
              noun={noun}
              pending={isTransitioning}
              loading={Boolean(isLoading)}
              failed={Boolean(error)}
              declaresTotals={declaresTotals}
              pagination={
                showPager || showCellSelectionStats ? (
                  <DataTablePagination
                    table={table}
                    timing={timing}
                    showPaginationControls={showPager}
                    showCellSelectionStats={showCellSelectionStats}
                    variant={tableChromeVariant(embedded)}
                  />
                ) : undefined
              }
            >
              {footerContent}
            </TableFooterBar>
          ) : null}
          {rowContextMenu.menu}
          {desktopInspector && !embedded ? (
            <div
              className="absolute inset-y-0 right-0 w-(--side-panel-width) overflow-y-auto border-l border-border bg-card transition-[opacity,translate] duration-(--brand-motion-standard) ease-cozy starting:translate-x-4 starting:opacity-0"
              data-desktop-inspector
            >
              {desktopInspector}
            </div>
          ) : null}
        </div>
      </CellSelectionContext.Provider>
    </>
  );
}

function tableChrome<TItem extends RowData>({
  table,
  embedded,
  showColumnMenu,
  actions,
  bulkActionBar,
  additionalToolbarContent,
  inspectorToggle,
  toolbarMode,
  hasPageIdentity,
  hasWorkbenchTarget,
}: Pick<
  RTableProps<TItem>,
  | "table"
  | "embedded"
  | "showColumnMenu"
  | "actions"
  | "bulkActionBar"
  | "additionalToolbarContent"
  | "inspectorToggle"
  | "toolbarMode"
> & {
  hasPageIdentity: boolean;
  hasWorkbenchTarget: boolean;
}) {
  const hasFilterConfig = Boolean(
    table.options.meta?.primarySearch ||
    table.options.meta?.filterFields?.length ||
    table
      .getAllLeafColumns()
      .some((column) => column.columnDef.meta?.filterConfig),
  );
  const hasToolbarContent = Boolean(
    actions ?? bulkActionBar ?? additionalToolbarContent ?? hasFilterConfig,
  );
  return {
    showToolbar:
      toolbarMode !== "none" &&
      (!embedded || showColumnMenu || hasToolbarContent),
    showPagination:
      (!embedded && !isUnpaged(table.state.pagination.pageSize)) ||
      table.getPageCount() > 1,
    topLevelInspectorToggle: embedded ? null : inspectorToggle,
    externalToolbar:
      !embedded &&
      (toolbarMode === "external" ||
        (toolbarMode === "auto" && (hasPageIdentity || hasWorkbenchTarget))),
  };
}

function RTableInner<TItem extends RowData>(props: RTableProps<TItem>) {
  const {
    table,
    additionalToolbarContent,
    actions,
    inspectorToggle,
    bulkActionBar,
    bulkActionPreview,
    isLoading = false,
    error,
    ariaLabel = "Data Table",
    timing,
    entity,
    getMobileDetailsHref,
    disableMobileDetailsHref,
    renderMobileRowFooter,
    onRowClick,
    currentRowId,
    onRowHover,
    onRowHoverEnd,
    infiniteScroll,
    refreshControls,
    groupConfig,
    rowDetail,
    nestToggle,
    rowLines = "single",
    batchCommands,
    getRowClassName,
    verticalAlign = "middle",
    embedded = false,
    showColumnMenu = false,
    toolbarMode = "auto",
    emptyState,
    showCellSelectionStats = false,
    desktopInspector,
    inspector,
    filterOptionHints,
    footerContent,
  } = props;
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
  const controller = useDataTableController({
    retainedItemKey: retainedRow?.key ?? null,
    table,
    embedded,
    infiniteScroll,
    groupConfig,
    detailRowIds: rowDetail?.openIds,
    verticalAlign,
    onRowClick,
    rowLines,
  });
  const pageIdentity = usePageIdentity();
  const workbenchTarget = usePageWorkbenchTarget();
  const {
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
    stickyIndex,
    styles,
    tableContainerRef,
    tableContainerWidth,
    totalSize,
    unpaintedColumns,
    virtualRows,
    scrollToFlatRow,
  } = controller;
  const rowContextMenu = useRowContextMenu(table, rows);
  const paintedColumns = table
    .getVisibleLeafColumns()
    .filter((column) => !unpaintedColumns.has(column.id));
  // Inset from the table's start edge, the same sum the sticky offsets use.
  const sectionColumnTotals = (
    totals: readonly GroupColumnTotal[] | undefined,
  ): SectionColumnTotal[] =>
    (totals ?? []).flatMap((total) => {
      const index = paintedColumns.findIndex(
        (column) => column.id === total.columnId,
      );
      const column = paintedColumns[index];
      if (!column) return [];
      return [
        {
          columnId: total.columnId,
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
  const stepRow = useCallback(
    (direction: -1 | 1) => {
      const index = rows.findIndex((row) => row.id === currentRowId);
      const next = index < 0 ? undefined : rows[index + direction];
      if (!next || !onRowClick) return false;
      scrollToFlatRow(index + direction);
      onRowClick(next);
      return true;
    },
    [rows, currentRowId, onRowClick, scrollToFlatRow],
  );
  const columnHeadHeight = useColumnHeadHeight(
    tableContainerRef,
    groupConfig !== undefined && !isMobile,
  );

  // Desktop tables keep one cell interaction mode through loading and refresh.
  // The controller separately gates the range engine when its row model is not
  // ready; switching click/clipboard behavior mid-gesture loses editor intent.
  const cellSelectionEnabled = !isMobile;

  // Embedded tables drop chrome that would carry no information: a toolbar
  // holding only the View menu + page-size control, and a pager for a list that
  // fits on one page (the rule mobile already applies to its inline pager).
  // A table with optional columns or filters needs its toolbar at rest, not
  // only once rows are selected (`bulkActionBar` is null until then).
  const {
    showToolbar,
    showPagination,
    topLevelInspectorToggle,
    externalToolbar,
  } = tableChrome({
    table,
    embedded,
    showColumnMenu,
    actions,
    bulkActionBar,
    additionalToolbarContent,
    inspectorToggle,
    toolbarMode,
    hasPageIdentity: pageIdentity !== null,
    hasWorkbenchTarget: workbenchTarget !== null,
  });

  // This deliberately stays outside a full-width table cell: page status is
  // bounded by the scroll pane, not by the table's total scroll width.
  const statusContent = (
    <TableStatus
      table={table}
      entity={entity}
      isLoading={isLoading}
      hydrated={hydrated}
      error={error}
      rows={rows}
      emptyState={emptyState}
      refreshControls={refreshControls}
    />
  );
  const hasStatusContent =
    !isLoading && hydrated && (Boolean(error) || rows.length === 0);
  const entityMediaRefs = collectTableEntityMediaRefs(
    table.getVisibleLeafColumns(),
    rows,
  );

  const desktopToolbar = showToolbar ? (
    <DesktopTableToolbar
      table={table}
      entity={entity}
      filterOptionHints={filterOptionHints}
      inspectorToggle={topLevelInspectorToggle}
      additionalToolbarContent={additionalToolbarContent}
      nestToggle={nestToggle}
      actions={actions}
      bulkActionBar={bulkActionBar}
      bulkActionPreview={bulkActionPreview}
      externalToolbar={externalToolbar}
      isTransitioning={isTransitioning}
      embedded={embedded}
      showColumnMenu={showColumnMenu}
    />
  ) : null;

  // One active row per table; see row-activity.
  const [rowActivity] = useState(createRowActivityStore);
  const renderTableBody = () => {
    // Keep loaded rows usable after a failed refresh; status lives below the table.
    if (!hydrated || (isLoading && rows.length === 0))
      return (
        <>
          {Array.from({ length: 10 }, (_, index) => (
            <TableRow
              key={`skeleton-${index}`}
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
          ))}
        </>
      );

    const bottomSpacerStyle = infiniteScroll
      ? undefined
      : ghostRowsStyle(dConfig.row);

    const renderVirtualRow = (virtualRow: VirtualItem) => {
      const item = resolveIndex(virtualRow.index);
      if (item.kind === "sentinel") {
        return (
          <TableRow
            key="infinite-sentinel"
            className="border-b border-hairline-soft bg-card hover:bg-card"
            style={{ height: `${virtualRow.size}px` }}
          >
            <TableCell
              colSpan={colSpan}
              className="text-center text-xs text-muted-foreground"
            >
              {isFetchingNextPage ? "Loading more…" : null}
            </TableCell>
          </TableRow>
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
              className="sticky z-[25] p-0"
              style={{ top: `${columnHeadHeight}px` }}
            >
              <SectionHeader
                title={item.title}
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
      if (item.kind === "add") {
        return (
          <TableRow
            key={`add-${item.key}`}
            data-group-add-row=""
            className="border-b border-hairline-soft bg-card hover:bg-card"
            style={{ height: `${virtualRow.size}px` }}
          >
            <TableCell colSpan={colSpan} className="h-full p-0">
              {/* Pinned to the pane's left edge, like a row detail. */}
              <div
                className="sticky left-0 h-full"
                style={
                  tableContainerWidth
                    ? { width: `${tableContainerWidth}px` }
                    : undefined
                }
              >
                {item.content}
              </div>
            </TableCell>
          </TableRow>
        );
      }
      if (item.kind === "detail") {
        const detailRow = rows[item.rowIndex]!;
        return (
          <TableRow
            key={`detail-${item.occurrenceKey ?? detailRow.id}`}
            ref={measureElement}
            data-index={virtualRow.index}
            className="border-b border-hairline-soft bg-card hover:bg-card"
          >
            <TableCell colSpan={colSpan} className="p-0">
              {/* Pinned to the pane's left edge so a wide table's detail
                  stays readable without scrolling sideways. */}
              <div
                className="sticky left-0"
                style={
                  tableContainerWidth
                    ? { width: `${tableContainerWidth}px` }
                    : undefined
                }
              >
                {rowDetail?.render(detailRow)}
              </div>
            </TableCell>
          </TableRow>
        );
      }
      // Grouped or not, a row item's `rowIndex` indexes `rows`.
      const row = rows[item.rowIndex]!;
      const treeStatus = serverTreeStatusOf(row.original);
      if (treeStatus)
        return (
          <TableRow
            key={item.occurrenceKey ?? row.id}
            className="border-b border-border"
            style={{ height: `${virtualRow.size}px` }}
          >
            <TableCell
              colSpan={colSpan}
              className="py-0"
              style={{ paddingLeft: `${row.depth * 1.25 + 0.5}rem` }}
            >
              <TreeStatusRow status={treeStatus} />
            </TableCell>
          </TableRow>
        );
      const batch = serverTreeBatchOf(row.original);
      if (batch && entity)
        return (
          <BatchRow
            key={item.occurrenceKey ?? row.id}
            entity={entity}
            row={row}
            batch={batch}
            height={`${virtualRow.size}px`}
            cellClassName={styles.cell}
            unpaintedColumns={unpaintedColumns}
            commands={batchCommands}
          />
        );
      return (
        <VirtualSelectionRow
          key={item.occurrenceKey ?? row.id}
          virtualKey={String(virtualRow.key)}
          retainVirtualRow={retainVirtualRow}
          table={table}
          rows={rows}
          row={row}
          rowIndex={item.rowIndex}
          height={`${virtualRow.size}px`}
          currentRowId={currentRowId}
          isDebugEnabled={isDebugEnabled}
          onRowClick={onRowClick}
          onRowHover={onRowHover}
          onRowHoverEnd={onRowHoverEnd}
          suppressCellRowClick={cellSelectionEnabled}
          rowClassName={(candidate) =>
            cn(styles.row, getRowClassName?.(candidate))
          }
          unpaintedColumns={unpaintedColumns}
          cellClassName={styles.cell}
          columnsKey={columnsKey}
          rowContentVersion={rowContentVersion}
        />
      );
    };

    // A detached sticky header starts the body, as before. Other retained
    // rows can be disjoint from the viewport: fill every gap, not only its ends.
    const stickyRow = virtualRows.find((row) => row.index === stickyIndex);
    const detachedSticky = stickyRow && stickyRow.end < controller.scrollOffset;
    const bodyRows: ReactNode[] = [];
    let cursor = 0;
    let gapIndex = 0;
    if (detachedSticky) {
      bodyRows.push(renderVirtualRow(stickyRow));
      cursor = stickyRow.size;
    }
    const spacer = (key: string, height: number, bottom = false) => (
      <tr key={key}>
        <td
          aria-label={
            bottom ? "Virtualized rows below" : "Virtualized rows above"
          }
          colSpan={colSpan}
          className="border-0 p-0"
          style={{
            height: `${height}px`,
            ...(bottom ? bottomSpacerStyle : ghostRowsStyle(dConfig.row)),
          }}
        />
      </tr>
    );
    for (const virtualRow of virtualRows) {
      if (detachedSticky && virtualRow === stickyRow) continue;
      const gap = virtualRow.start - cursor;
      if (gap > 0) bodyRows.push(spacer(`gap-${gapIndex++}`, gap));
      bodyRows.push(renderVirtualRow(virtualRow));
      cursor = Math.max(cursor, virtualRow.start) + virtualRow.size;
    }
    if (totalSize > cursor)
      bodyRows.push(spacer("gap-bottom", totalSize - cursor, true));
    return (
      <RowActivityStoreContext value={rowActivity}>
        <RowLinesContext value={dConfig.lines}>{bodyRows}</RowLinesContext>
      </RowActivityStoreContext>
    );
  };

  return (
    <EntityDisplayImagesProvider refs={entityMediaRefs}>
      <TableInspectorLayout
        inspector={
          inspector
            ? {
                ...inspector,
                content: inspector.content ? (
                  <TableRowStepContext.Provider value={stepRow}>
                    {inspector.content}
                  </TableRowStepContext.Provider>
                ) : null,
              }
            : undefined
        }
      >
        <Stack>
          {/* Without a toolbar, header Filter… opens beside the header. */}
          {showToolbar ? null : (
            <HeaderFilterEditor
              table={table}
              entity={entity}
              optionHints={filterOptionHints}
            />
          )}
          <DesktopTableView
            table={table}
            isLoading={isLoading || !hydrated}
            error={error}
            controller={controller}
            entity={entity}
            embedded={embedded}
            rowInspectorOpen={Boolean(inspector?.content || desktopInspector)}
            desktopInspector={
              desktopInspector ? (
                <TableRowStepContext.Provider value={stepRow}>
                  {desktopInspector}
                </TableRowStepContext.Provider>
              ) : undefined
            }
            externalToolbar={externalToolbar}
            desktopToolbar={desktopToolbar}
            showToolbar={showToolbar}
            infiniteScroll={infiniteScroll}
            showPagination={showPagination}
            showCellSelectionStats={showCellSelectionStats}
            timing={timing}
            ariaLabel={ariaLabel}
            cellSelectionEnabled={cellSelectionEnabled}
            statusContent={statusContent}
            hasStatusContent={hasStatusContent}
            tableBody={renderTableBody()}
            footerContent={footerContent}
            rowContextMenu={rowContextMenu}
          />

          {/* Mobile List View. Also rendered pre-hydration (see the desktop
          wrapper's breakpoint comment) so a phone's first paint is the
          shape-matched skeleton rather than a clipped desktop table. */}
          {(isMobile || !hydrated) && (
            <MobileListScreen
              table={table}
              entity={entity}
              getDetailsHref={getMobileDetailsHref}
              disableDetailsHref={disableMobileDetailsHref}
              renderRowFooter={renderMobileRowFooter}
              onRowClick={onRowClick}
              additionalToolbarContent={additionalToolbarContent}
              actions={actions}
              bulkActionBar={bulkActionBar}
              isLoading={isLoading}
              error={error}
              infiniteScroll={infiniteScroll}
              refreshControls={refreshControls}
              groupConfig={groupConfig}
              presentationSwitches={presentationSwitches(nestToggle)}
              isTransitioning={isTransitioning}
              rowContentVersion={rowContentVersion}
              portalWorkbenchUtilities={externalToolbar}
              showToolbar={showToolbar}
              showViewOptions={showMobileViewOptions({
                embedded,
                showColumnMenu,
                externalToolbar,
              })}
              toolbarVariant={tableChromeVariant(embedded)}
              emptyState={emptyState}
            />
          )}

          {/* Mobile keeps the inline pager, hidden when infinite scroll is active */}
          {isMobile && table.getPageCount() > 1 && !infiniteScroll && (
            <DataTablePagination
              table={table}
              timing={timing}
              variant={tableChromeVariant(embedded)}
            />
          )}
        </Stack>
      </TableInspectorLayout>
    </EntityDisplayImagesProvider>
  );
}

/**
 * The pinned column header's height, which a sticky section header sits
 * beneath. Measured because a column header can wrap or carry filters.
 */
function useColumnHeadHeight(
  paneRef: React.RefObject<HTMLDivElement | null>,
  enabled: boolean,
): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const head = enabled ? paneRef.current?.querySelector("thead") : null;
    if (!head || !globalThis.ResizeObserver) return;
    const measure = () => setHeight(head.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(head);
    return () => observer.disconnect();
  }, [enabled, paneRef]);
  return height;
}
