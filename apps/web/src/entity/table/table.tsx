import type { Entity } from "@cubby/schemas/entity";
import type { RowData } from "@tanstack/react-table";
import { flexRender } from "@tanstack/react-table";
import { cn } from "cn";

import "~/ui/data-ink/table/table.css";
import type { ComponentProps, ReactNode } from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { entities, EntityIcon, isBrowserRoutedEntity } from "~/entity/entities";
import { usePageWorkbench, usePageWorkbenchTarget } from "~/entity/page/page";
import { formatCount } from "~/lib/number-format";
import type { QueryTiming } from "~/lib/query-timing";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import type { BulkActionPreview } from "~/ui/data-ink/table/bulk-actions.types";
import {
  columnMoneySummary,
  tableMoneyTotals,
} from "~/ui/data-ink/table/bulk/table-money";
import {
  pinnedColumnPosition,
  columnWidthValue,
  pinnedColumnWidthVariables,
  usePhotoGalleryPinning,
  spacerWidthValue,
} from "~/ui/data-ink/table/column-layout";
import { ColumnMarkContext } from "~/ui/data-ink/table/column-presentation";
import { DataTablePagination } from "~/ui/data-ink/table/data-table-pagination";
import {
  setTableDensity,
  TableDensityOverrideContext,
  useRowDensity,
} from "~/ui/data-ink/table/density";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { collectTableEntityMediaRefs } from "~/ui/data-ink/table/table-entity-media";
import type {
  CubbyColumn,
  CubbyTable as ITable,
  CubbyRow as Row,
} from "~/ui/data-ink/table/table-features";
import { isUnpaged } from "~/ui/data-ink/table/table-features";
import { useDataTableController } from "~/ui/data-ink/table/use-data-table-controller";
import type { GroupConfig } from "~/ui/data-ink/table/use-grouped-list";
import {
  VirtualTableBody,
  type VirtualTableBodyHandle,
  type VirtualRecordRow,
} from "~/ui/data-ink/table/virtual-body";
import { TreeStatusRow } from "~/ui/data-ink/tree-status-row";
import { Picker } from "~/ui/forms/picker";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ListIcon } from "~/ui/icons/list.gen";
import { OutlineIcon } from "~/ui/icons/outline.gen";
import { ValueChangeScope } from "~/ui/machinery/value-change";
import { QueryRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "~/ui/primitives/dropdown-menu";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import {
  Table,
  TableCell,
  TableFooter,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import {
  FloatingInspectorLayout,
  useInFloatingInspectorHost,
} from "~/ui/surfaces/floating-inspector";
import { TableRowStepContext } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

import {
  type EntityActionsEntry,
  EntityActionsProvider,
  useEntityActions,
} from "../actions/entity-actions";
import { EntityDisplayImagesProvider } from "../entity-media/entity-display-images";
import type { InfiniteScrollControls } from "../hooks/use-infinite-table-list";
import {
  foldedGroupRowOf,
  serverTreeBatchOf,
  serverTreeStatusOf,
} from "../hooks/use-server-tree-children";
import type { BatchCommand } from "./batch-command";
import { BatchRow } from "./batch-row";
import { DataTableToolbar } from "./data-table-toolbar";
import { DesktopDataRow as DataRow } from "./desktop-data-row";
import { TableEmptyState } from "./entity-empty-states";
import { FoldedGroupRow } from "./folded-group-row";
import { HeaderTableControls } from "./ledger-filters";
import { useListQuery } from "./list-query-context";
import { useRowContextMenu } from "./row-context-menu";
import { TableFooterBar } from "./table-footer-bar";
import TableHeaderLayout from "./table-header-layout";

const DENSITY_OPTIONS = [
  { value: "comfortable", label: "Comfortable" },
  { value: "dense", label: "Compact" },
  { value: "photos", label: "Photos" },
] as const;

/**
 * The Display menu's density switch: 34px two-line Ink rows or 28px
 * single-line Compact rows.
 */
function TableDensityToggle() {
  const override = useContext(TableDensityOverrideContext);
  const { density } = useRowDensity({});
  return (
    <Picker
      mode="segmented"
      label="Row density"
      className="shrink-0 text-2xs"
      options={DENSITY_OPTIONS}
      value={density}
      onValueChange={(next) => {
        if (next === "comfortable" || next === "dense" || next === "photos") {
          (override?.setDensity ?? setTableDensity)(next);
        }
      }}
    />
  );
}

type DesktopPaneStyle = React.CSSProperties & {
  "--row-accent"?: string;
};

function desktopPaneStyle({
  embedded,
  fillViewport,
  growWithRows,
  paneMaxHeight,
  entity,
}: {
  embedded: boolean;
  fillViewport: boolean;
  growWithRows: boolean;
  paneMaxHeight: number | null;
  entity?: Entity;
}): DesktopPaneStyle {
  const style: DesktopPaneStyle = {};
  if (entity && isBrowserRoutedEntity(entity))
    style["--row-accent"] = entities[entity].color.accent;
  if (embedded && fillViewport) {
    // A relation table alone on its tab grows down to the viewport's bottom
    // edge; it sets no height, so a short table stays compact.
    style.maxHeight =
      paneMaxHeight === null ? "calc(100dvh - 14rem)" : `${paneMaxHeight}px`;
    return style;
  }
  if (embedded && growWithRows) return style;
  // Match the virtualizer's initial estimate so the first layout cannot mount
  // the whole page and request more rows before the pane is measured.
  const height =
    embedded || paneMaxHeight === null ? "60vh" : `${paneMaxHeight}px`;
  style.maxHeight = height;
  // A page list fills its pane, so the footer holds the viewport's bottom edge
  // however few rows there are.
  if (!embedded) style.height = height;
  return style;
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
  /**
   * An embedded table drawing only its first rows: the footer says so in place
   * of its row count, and its totals say they cover every row.
   */
  heldRows?: { note: ReactNode; total: number | undefined } | null;
  /**
   * An embedded table's totals as its record states them, one footer row each,
   * in place of the count and sums the footer works out from its rows.
   */
  statedTotals?: {
    /** The column each value sits under; its label sits under the name. */
    columnId: string;
    rows: readonly { id: string; label: ReactNode; value: ReactNode }[];
  };
  timing?: QueryTiming;
  /** Entity owning the table’s query, actions and empty state. */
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
  /**
   * Why these rows show no image column. Only rows that are not records take
   * one (usage tallies, aggregates, nutrients); a table of records adds
   * `createImageColumn`, with `imageRef` when its rows are about a record.
   */
  withoutImages?: string;
  /** Callback when a row is clicked. */
  onRowClick?: (row: Row<TItem>) => void;
  /** Double-click: open the row past its peek (the Nested Sheet). */
  onRowOpen?: (row: Row<TItem>) => void;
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
  /** Infinite scrolling and the loaded-result count. */
  infiniteScroll?: InfiniteScrollControls;
  /** Retry a failed list read. */
  refreshControls?: {
    onRefresh: () => Promise<void>;
  };
  /** The active Group by choice and its server sections. */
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
   * An `embedded` table that is its tab's only content: its pane may grow to
   * the viewport's bottom edge instead of the stacked 60vh cap.
   */
  fillViewport?: boolean;
  /**
   * An `embedded` table whose rows must all be in view at once, such as a
   * receipt above its total: the pane grows with them and never scrolls down.
   */
  growWithRows?: boolean;
  /** Fill a height-bounded flex workbench. Only the table rows scroll. */
  fillContainer?: boolean;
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
  /**
   * A floating row surface (Peek popover, Nested Sheet) that reserves no
   * width and steps this table's current row with J/K.
   */
  rowOverlay?: ReactNode;
  /** Server-side facet counts for the table's filter controls. */
  filterOptionHints?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  /**
   * Table-owned row inspector: a floating card over the table's end edge (a
   * detent sheet on phones). J/K step this table's current row.
   */
  inspector?: {
    /** The open panel, or null when nothing is inspected. */
    content: ReactNode;
    title: string;
    onClose: () => void;
  } & Pick<
    ComponentProps<typeof FloatingInspectorLayout>,
    "pin" | "wide" | "selection" | "returnFocus"
  >;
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
    <FloatingInspectorLayout
      panel={inspector.content}
      title={inspector.title}
      onClose={inspector.onClose}
      selection={inspector.selection ?? currentRowBox}
      pin={inspector.pin}
      wide={inspector.wide}
      returnFocus={inspector.returnFocus}
      className="md:has-[>dialog[data-peek-popover]]:[--floating-inspector-inset:calc(min(var(--side-panel-width),60vw)+2.5rem)]"
    >
      {children}
    </FloatingInspectorLayout>
  );
}

/** The inspected row, so the card can jump off it when it would cover it. */
const currentRowBox = () =>
  document
    .querySelector("tr.table-record-row[data-current='true']")
    ?.getBoundingClientRect() ?? null;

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
  error,
  hasRows,
  emptyState,
  refreshControls,
}: Pick<
  RTableProps<TItem>,
  "table" | "entity" | "error" | "emptyState" | "refreshControls"
> & {
  hasRows: boolean;
}): ReactNode {
  if (error) {
    return hasRows ? (
      <QueryRefreshStatus error={error} onRetry={refreshControls?.onRefresh} />
    ) : (
      <InlineLoadFailure error={error} onRetry={refreshControls?.onRefresh} />
    );
  }
  return emptyState || <TableEmptyState entity={entity} table={table} />;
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
  fillViewport,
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
  | "fillViewport"
  | "showColumnMenu"
> & {
  externalToolbar: boolean;
  isTransitioning: boolean;
}) {
  // `additionalToolbarContent` is a live status readout (e.g. a ledger's
  // running total) — it stays visible inline in the query tier
  // at both densities, never folded into a menu a caller would have to open
  // to read it. Only the interactive `inspectorToggle`/nested-list toggle
  // move into the page-mode `Actions ▾` menu; embedded keeps them inline too.
  const densityOverride = useContext(TableDensityOverrideContext);
  const inlineExtras = (
    <div className="flex flex-wrap items-center gap-2">
      {additionalToolbarContent}
      {embedded && nestToggle && <NestedListToggle toggle={nestToggle} />}
    </div>
  );
  const actionsMenuExtra = !embedded && (
    <>
      {inspectorToggle && (
        <div className="flex flex-wrap items-center gap-1 px-1 py-1">
          {inspectorToggle}
        </div>
      )}
      {nestToggle && <NestedListMenuItem toggle={nestToggle} />}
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
      densityControl={
        (!densityOverride || densityOverride.setDensity) &&
        (!embedded || fillViewport) ? (
          <TableDensityToggle />
        ) : undefined
      }
      actions={
        embedded && inspectorToggle ? (
          <>
            {actions}
            {inspectorToggle}
          </>
        ) : (
          actions
        )
      }
      bulkActionBar={bulkActionBar}
      showViewOptions={!embedded || showColumnMenu}
      portalWorkbenchUtilities={externalToolbar}
      isTransitioning={isTransitioning}
      variant={embedded ? "embedded" : "page"}
      embeddedGroupLabel={fillViewport ? "Breakdown" : undefined}
      className={embedded ? "px-2 py-1" : "px-4 py-1"}
    />
  );
}

/** A server tree's nested/flat switch (`list.tree.toggle`). */
export interface NestToggle {
  nested: boolean;
  onNestedChange: (nested: boolean) => void;
}

function NestedListToggle({ toggle }: { toggle: NestToggle }) {
  return (
    <Button
      variant="ghost"
      size="icon-lg"
      className="shrink-0"
      onClick={() => toggle.onNestedChange(!toggle.nested)}
      aria-label={toggle.nested ? "Show flat list" : "Show nested list"}
    >
      {toggle.nested ? (
        <ListIcon className="size-4" />
      ) : (
        <OutlineIcon className="size-4" />
      )}
    </Button>
  );
}

function NestedListMenuItem({ toggle }: { toggle: NestToggle }) {
  return (
    <DropdownMenuItem
      onClick={() => toggle.onNestedChange(!toggle.nested)}
      aria-label={toggle.nested ? "Show flat list" : "Show nested list"}
    >
      <CheckIcon className={toggle.nested ? "opacity-100" : "opacity-0"} />
      Nested
    </DropdownMenuItem>
  );
}

/** Where a footer counts rows: under the name, or the first fact of a table that shows none. */
function rowCountColumnId<TItem extends RowData>(
  columns: readonly CubbyColumn<TItem, unknown>[],
) {
  const facts = columns.filter(
    ({ columnDef }) => (columnDef.meta?.entityColumnRole ?? "fact") === "fact",
  );
  return (
    columns.find(
      ({ columnDef }) => columnDef.meta?.entityColumnRole === "identity",
    ) ??
    facts.find((column) => columnMoneySummary(column) === "none") ??
    facts[0]
  )?.id;
}

/**
 * An embedded table's ruled totals row, in the pinned headers' coordinate
 * system: the row count under the identity and a sum under each money column
 * additive for the record the table sits on. Server aggregates keep their
 * full-set totals; other money columns sum the loaded rows. A single row
 * needs no footer, unless the record states totals of its own.
 */
function PinnedTableFooter<TItem extends RowData>({
  table,
  unpaintedColumns,
  heldRows,
  statedTotals,
}: {
  table: ITable<TItem>;
  unpaintedColumns: ReadonlySet<string>;
  heldRows: RTableProps<TItem>["heldRows"];
  statedTotals: RTableProps<TItem>["statedTotals"];
}) {
  const count =
    table.options.meta?.serverTotals?.totalCount ??
    table.getFilteredRowModel().rows.length;
  if (statedTotals ? statedTotals.rows.length === 0 : count < 2) return null;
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
  const labelColumnId = rowCountColumnId(
    (footerGroups[0]?.leading ?? []).map(({ column }) => column),
  );
  const rows: {
    id: string;
    group: (typeof footerGroups)[number];
    contentFor: (columnId: string) => ReactNode;
  }[] = statedTotals
    ? footerGroups.slice(0, 1).flatMap((group) =>
        statedTotals.rows.map(({ id, label, value }) => ({
          id,
          group,
          contentFor: (columnId) =>
            columnId === statedTotals.columnId
              ? value
              : columnId === labelColumnId
                ? label
                : null,
        })),
      )
    : footerGroups.map((group) => ({
        id: group.id,
        group,
        contentFor: (columnId) =>
          columnId === labelColumnId ? heldRows?.note : undefined,
      }));
  return (
    <TableFooter className="border-t border-hairline-strong bg-card text-sm font-semibold">
      {rows.map(({ id, group, contentFor }) => (
        <TableRow key={id} className="hover:bg-card">
          {group.leading.map((header) => (
            <PinnedFooterCell
              key={header.id}
              header={header}
              table={table}
              heldRows={heldRows}
              content={contentFor(header.column.id)}
            />
          ))}
          <TableCell
            data-spacer
            aria-hidden
            className="border-t border-hairline-strong"
          />
          {group.trailing.map((header) => (
            <PinnedFooterCell
              key={header.id}
              header={header}
              table={table}
              heldRows={heldRows}
              content={contentFor(header.column.id)}
            />
          ))}
        </TableRow>
      ))}
    </TableFooter>
  );
}

function PinnedFooterCell<TItem extends RowData>({
  header,
  table,
  heldRows,
  content,
}: {
  header: ReturnType<
    ITable<TItem>["getStartFooterGroups"]
  >[number]["headers"][number];
  table: ITable<TItem>;
  heldRows: RTableProps<TItem>["heldRows"];
  /** Drawn in place of this cell's own content; null leaves it empty. */
  content?: ReactNode;
}) {
  const { pinned, boundary, inset } = pinnedColumnPosition(
    table,
    header.column,
  );
  const loaded = table.getFilteredRowModel().rows;
  const moneySummary = columnMoneySummary(header.column);
  const summarize = moneySummary !== "none";
  const money = summarize
    ? tableMoneyTotals([header.column], loaded)[0]
    : undefined;
  const serverTotal = summarize
    ? table.options.meta?.serverTotals?.sums?.[header.column.id]
    : undefined;
  // The drawn rows' own sum would pass for the whole while others are held.
  const total = serverTotal ?? (heldRows ? undefined : money?.value);
  const identity =
    header.column.columnDef.meta?.entityColumnRole === "identity";
  const population = table.options.meta?.serverTotals?.totalCount;
  const count = population ?? loaded.length;
  const footer =
    content !== undefined ? (
      content
    ) : total !== undefined ? (
      moneySummary === "avg" || heldRows ? (
        <span className="inline-flex max-w-full flex-wrap items-baseline justify-end gap-x-1">
          <span className="font-sans text-xs font-normal whitespace-nowrap text-muted-foreground">
            {[
              moneySummary === "avg" ? "avg" : null,
              heldRows
                ? `all ${heldRows.total === undefined ? "" : formatCount(heldRows.total)}`.trim()
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <CurrencyValue value={total} interactive={false} />
        </span>
      ) : (
        <CurrencyValue value={total} interactive={false} />
      )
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
      data-entity-column-role={header.column.columnDef.meta?.entityColumnRole}
      colSpan={header.colSpan}
      className={cn(
        "h-(--table-row-height) border-t border-hairline-strong px-2 py-0",
        header.column.columnDef.meta?.className,
        // Totals end on their figures' edge.
        (header.column.columnDef.meta?.numeric || money) && "text-right",
        pinned && "sticky z-20 bg-card",
        boundary,
      )}
      style={inset}
    >
      {header.isPlaceholder || table.options.meta?.previousRows ? null : footer}
    </TableCell>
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
  children: ReactNode;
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
      {children}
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
    content = (
      <EntityActionsProvider value={rowActions}>
        {content}
      </EntityActionsProvider>
    );
  }
  // Nested, not merged in one call: each entity needs its own hook instance,
  // and the provider merges what it finds above it.
  if (subjectEntity && subjectEntity !== entity) {
    content = (
      <TableWithEntityActions key={subjectEntity} entity={subjectEntity}>
        {content}
      </TableWithEntityActions>
    );
  }
  // Only when nobody published: resolving a second instance for an entity a
  // surface already resolved would give the bar's actions and their dialogs
  // different state.
  if (entity && !rowActions) {
    content = (
      <TableWithEntityActions key={entity} entity={entity}>
        {content}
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

function renderEntityTableRow<TItem extends RowData>(
  {
    row,
    rowIndex,
    virtualKey,
    height,
    isSelected,
    centerColumnWindow,
  }: VirtualRecordRow<TItem>,
  {
    entity,
    batchCommands,
    currentRowId,
    onRowClick,
    onRowOpen,
    onRowHover,
    onRowHoverEnd,
    getRowClassName,
  }: RTableProps<TItem>,
  {
    styles,
    colSpan,
    unpaintedColumns,
    columnsKey,
    columnCache,
    isDebugEnabled,
    rowContentVersion,
  }: ReturnType<typeof useDataTableController<TItem>>,
) {
  const treeStatus = serverTreeStatusOf(row.original);
  if (treeStatus)
    return (
      <TableRow
        key={virtualKey}
        className="border-b border-border"
        style={{ height: height }}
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
        key={virtualKey}
        entity={entity}
        row={row}
        batch={batch}
        height={height}
        cellClassName={styles.cell}
        unpaintedColumns={unpaintedColumns}
        commands={batchCommands}
      />
    );
  const foldedGroup = foldedGroupRowOf(row.original);
  if (foldedGroup)
    return (
      <FoldedGroupRow
        key={virtualKey}
        row={row}
        group={foldedGroup}
        height={height}
        cellClassName={styles.cell}
        unpaintedColumns={unpaintedColumns}
      />
    );
  return (
    <DataRow
      key={virtualKey}
      virtualKey={virtualKey}
      row={row}
      rowIndex={rowIndex}
      isSelected={isSelected}
      height={height}
      isCurrent={currentRowId === row.id}
      isExpanded={row.getIsExpanded()}
      isDebugEnabled={isDebugEnabled}
      onRowClick={onRowClick}
      onRowOpen={onRowOpen}
      onRowHover={onRowHover}
      onRowHoverEnd={onRowHoverEnd}
      rowClassName={cn(styles.row, getRowClassName?.(row))}
      unpaintedColumns={unpaintedColumns}
      cellClassName={styles.cell}
      columnsKey={columnsKey}
      columnCache={columnCache}
      rowContentVersion={rowContentVersion}
      centerColumnWindow={centerColumnWindow}
    />
  );
}

function DesktopTableView<TItem extends RowData>({
  table,
  isLoading,
  error,
  controller,
  entity,
  embedded = false,
  fillViewport = false,
  growWithRows = false,
  fillContainer = false,
  externalToolbar,
  desktopToolbar,
  infiniteScroll,
  showPagination,
  timing,
  ariaLabel,
  heldRows,
  statedTotals,
  statusContent,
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
  | "fillViewport"
  | "growWithRows"
  | "fillContainer"
  | "infiniteScroll"
  | "timing"
  | "ariaLabel"
  | "heldRows"
  | "statedTotals"
  | "footerContent"
> & {
  rowContextMenu: ReturnType<typeof useRowContextMenu<TItem>>;
  controller: ReturnType<typeof useDataTableController<TItem>>;
  externalToolbar: boolean;
  desktopToolbar: ReactNode;
  showPagination: boolean;
  statusContent: ReactNode;
  tableBody: ReactNode;
}) {
  const {
    unpaintedColumns,
    columnSizeVars,
    isDebugEnabled,
    isTransitioning,
    paneWrapperRef,
    paneMaxHeight,
    rows,
    scrollRestorationId,
    styles,
    tableContainerRef,
    cellFit,
  } = controller;
  const declaresTotals = useListQuery(entity)?.declaresTotals ?? false;
  const { density } = controller.dConfig;
  // A floating inspector covers the pane's end edge: the toolbar and the
  // scrollport stop short of it, so no column ever runs underneath.
  const trailingRoom = useInFloatingInspectorHost();

  const paneStyle = fillContainer
    ? undefined
    : desktopPaneStyle({
        embedded,
        fillViewport,
        growWithRows,
        paneMaxHeight,
        entity,
      });
  const showPager = !infiniteScroll && showPagination;
  // A page list always carries its footer; an embedded table only when it has
  // something to say, so a short relation table spends no row on chrome.
  const showFooter = !embedded || showPager;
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
        <div
          className={cn(
            "shrink-0 border-b border-hairline-soft bg-card [&:empty]:hidden",
            trailingRoom && "me-(--floating-inspector-inset)",
          )}
        >
          {desktopToolbar}
        </div>
      ) : null}
      <div
        ref={paneWrapperRef}
        data-slot="table-pane"
        // Swaps styles.css's comfortable row/head pair for the 28px/28px pair.
        data-table-density={density}
        className={cn(
          // Inline-size containment: however wide its columns, the table
          // scrolls inside this pane and never widens a parent track.
          "relative flex flex-col bg-card [contain:inline-size]",
          !embedded && "border-r border-b border-[var(--border)]",
          fillContainer && "min-h-0 flex-1",
        )}
        style={paneStyle}
      >
        {desktopToolbar && !externalToolbar ? (
          <div
            className={cn(
              "shrink-0 border-b border-hairline-soft bg-card",
              trailingRoom && "me-(--floating-inspector-inset)",
            )}
          >
            {desktopToolbar}
          </div>
        ) : null}
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Right-clicking a row delegates through the scroll container to open the row's action menu. */}
        <section
          ref={tableContainerRef}
          data-scroll-restoration-id={scrollRestorationId}
          aria-label={ariaLabel}
          className={cn(
            "min-h-0 flex-1 overflow-auto bg-card outline-none",
            trailingRoom && "me-(--floating-inspector-inset)",
          )}
          onContextMenu={rowContextMenu.onContextMenu}
        >
          <Table
            layout="fixed"
            data-cell-fit={cellFit}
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
            {tableBody}
            {embedded && (
              <PinnedTableFooter
                table={table}
                unpaintedColumns={unpaintedColumns}
                heldRows={heldRows}
                statedTotals={statedTotals}
              />
            )}
          </Table>
          {statusContent ? (
            <div className="sticky left-0 flex min-h-24 w-full items-center justify-center overflow-hidden px-2 py-4">
              {statusContent}
            </div>
          ) : null}
        </section>
        {showFooter ? (
          <TableFooterBar
            table={table}
            loadedRows={
              !infiniteScroll && !table.options.manualPagination
                ? table.getPrePaginatedRowModel().rows.length
                : rows.length
            }
            hasMore={infiniteScroll?.hasNextPage ?? false}
            noun={noun}
            pending={isTransitioning}
            loading={Boolean(isLoading)}
            failed={Boolean(error)}
            declaresTotals={declaresTotals}
            pagination={
              showPager ? (
                <DataTablePagination
                  table={table}
                  timing={timing}
                  variant={embedded ? "embedded" : "page"}
                />
              ) : undefined
            }
          >
            {footerContent}
          </TableFooterBar>
        ) : null}
        {rowContextMenu.menu}
      </div>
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
  const hasToolbarContent =
    hasFilterConfig ||
    [actions, bulkActionBar, additionalToolbarContent].some(
      (slot) => slot != null && typeof slot !== "boolean" && slot !== "",
    );
  return {
    showToolbar:
      toolbarMode !== "none" &&
      (!embedded || showColumnMenu || hasToolbarContent),
    showPagination:
      (!embedded && !isUnpaged(table.state.pagination.pageSize)) ||
      table.getPageCount() > 1,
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
    onRowClick,
    currentRowId,
    infiniteScroll,
    refreshControls,
    groupConfig,
    rowDetail,
    nestToggle,
    verticalAlign = "middle",
    embedded = false,
    fillViewport = false,
    fillContainer = false,
    showColumnMenu = false,
    toolbarMode = "auto",
    emptyState,
    rowOverlay,
    inspector,
    filterOptionHints,
    footerContent,
  } = props;
  usePhotoGalleryPinning(table, embedded);
  const workbenchTarget = usePageWorkbenchTarget();
  const controller = useDataTableController({
    workbenchTarget,
    table,
    embedded,
    infiniteScroll,
    groupConfig,
    detailRowIds: rowDetail?.openIds,
    verticalAlign,
  });
  const hasPageIdentity = usePageWorkbench();
  const { rows, columnsKey, tableContainerRef, dConfig, isTransitioning } =
    controller;
  const bodyRef = useRef<VirtualTableBodyHandle>(null);
  const rowContextMenu = useRowContextMenu(table, rows);
  const previousRows = table.options.meta?.previousRows;
  const stepRow = useCallback(
    (direction: -1 | 1) => {
      const index = rows.findIndex((row) => row.id === currentRowId);
      if (index < 0 || !onRowClick || previousRows) return false;
      for (
        let i = index + direction;
        i >= 0 && i < rows.length;
        i += direction
      ) {
        const next = rows[i];
        if (
          !next ||
          serverTreeStatusOf(next.original) ||
          (entity && serverTreeBatchOf(next.original)) ||
          foldedGroupRowOf(next.original)
        )
          continue;
        bodyRef.current?.scrollToFlatRow(i);
        onRowClick(next);
        return true;
      }
      return false;
    },
    [rows, currentRowId, entity, onRowClick, previousRows],
  );
  const columnHeadHeight = useColumnHeadHeight(
    tableContainerRef,
    groupConfig !== undefined,
    dConfig.header,
  );

  // Embedded tables drop chrome that would carry no information: a toolbar
  // holding only the View menu + page-size control, and a pager for a list that
  // fits on one page.
  // A table with optional columns or filters needs its toolbar at rest, not
  // only once rows are selected (`bulkActionBar` is null until then).
  const { showToolbar, showPagination, externalToolbar } = tableChrome({
    table,
    embedded,
    showColumnMenu,
    actions,
    bulkActionBar,
    additionalToolbarContent,
    toolbarMode,
    hasPageIdentity,
    hasWorkbenchTarget: workbenchTarget !== null,
  });

  // This deliberately stays outside a full-width table cell: page status is
  // bounded by the scroll pane, not by the table's total scroll width.
  const statusContent =
    !isLoading && (Boolean(error) || rows.length === 0) ? (
      <TableStatus
        table={table}
        entity={entity}
        error={error}
        hasRows={rows.length > 0}
        emptyState={emptyState}
        refreshControls={refreshControls}
      />
    ) : null;
  const entityMediaRefs = useMemo(
    () => collectTableEntityMediaRefs(table.getVisibleLeafColumns(), rows),
    // oxlint-disable-next-line react/exhaustive-deps -- columnsKey tracks the visible columns on the stable table
    [rows, columnsKey],
  );

  const desktopToolbar = showToolbar ? (
    <DesktopTableToolbar
      table={table}
      entity={entity}
      filterOptionHints={filterOptionHints}
      inspectorToggle={embedded && !fillViewport ? null : inspectorToggle}
      additionalToolbarContent={additionalToolbarContent}
      nestToggle={nestToggle}
      actions={actions}
      bulkActionBar={bulkActionBar}
      bulkActionPreview={bulkActionPreview}
      externalToolbar={externalToolbar}
      isTransitioning={isTransitioning}
      embedded={embedded}
      fillViewport={fillViewport || fillContainer}
      showColumnMenu={showColumnMenu}
    />
  ) : null;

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
        <Stack className={fillContainer ? "min-h-0 flex-1" : undefined}>
          {/* Without a toolbar, the headers filter and hide in place. */}
          {showToolbar ? null : (
            <HeaderTableControls
              table={table}
              entity={entity}
              optionHints={filterOptionHints}
            />
          )}
          <DesktopTableView
            table={table}
            isLoading={isLoading}
            error={error}
            controller={controller}
            entity={entity}
            embedded={embedded}
            fillViewport={fillViewport}
            fillContainer={fillContainer}
            externalToolbar={externalToolbar}
            desktopToolbar={desktopToolbar}
            infiniteScroll={infiniteScroll}
            showPagination={showPagination}
            timing={timing}
            ariaLabel={ariaLabel}
            heldRows={props.heldRows}
            statedTotals={props.statedTotals}
            growWithRows={props.growWithRows}
            statusContent={statusContent}
            tableBody={
              <VirtualTableBody
                ref={bodyRef}
                table={table}
                controller={controller}
                columnHeadHeight={columnHeadHeight}
                renderRecordRow={(entry) =>
                  renderEntityTableRow(entry, props, controller)
                }
                rowDetail={rowDetail}
                isLoading={isLoading}
                infiniteScroll={infiniteScroll}
              />
            }
            footerContent={footerContent}
            rowContextMenu={rowContextMenu}
          />
        </Stack>
        {rowOverlay ? (
          <TableRowStepContext.Provider value={stepRow}>
            {rowOverlay}
          </TableRowStepContext.Provider>
        ) : null}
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
  headerHeight: number,
): number {
  const [height, setHeight] = useState(headerHeight);
  useLayoutEffect(() => {
    const head = enabled ? paneRef.current?.querySelector("thead") : null;
    if (!head) return;
    const measure = () =>
      setHeight(head.getBoundingClientRect().height || headerHeight);
    measure();
    if (!globalThis.ResizeObserver) return;
    const observer = new ResizeObserver(measure);
    observer.observe(head);
    return () => observer.disconnect();
  }, [enabled, paneRef, headerHeight]);
  return height;
}
