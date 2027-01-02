import type { Entity } from "@cubby/schemas/entity";
import { useQueryClient } from "@tanstack/react-query";
import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";

import { defaultListGroupBy } from "~/entity/entity-list/list-grouping";
import { viewsForEntity } from "~/entity/model/view-manifest";
import { usePageWorkbench, usePageWorkbenchTarget } from "~/entity/page/page";
import {
  defaultSortDirectionFor,
  defaultSortFor,
} from "~/entity/sortable-fields";
import { copyTextWithToast } from "~/lib/clipboard";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import {
  isLiveTableLayoutCustomized,
  isLockedColumn,
} from "~/ui/data-ink/table/column-layout";
import { FieldPresentationMark } from "~/ui/data-ink/table/column-presentation";
import { ColumnVisibilityList } from "~/ui/data-ink/table/data-table-view-options";
import type { CubbyTable as Table } from "~/ui/data-ink/table/table-features";
import { sortableFields } from "~/ui/data-ink/table/table-meta";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { RowsIcon } from "~/ui/icons/rows.gen";
import { SavedViewIcon } from "~/ui/icons/saved-view.gen";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSubmenu,
  DropdownMenuSubmenuContent,
  DropdownMenuSubmenuTrigger,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Row } from "~/ui/surfaces/row";
import { Toolbar } from "~/ui/surfaces/toolbar";

import { SavedViewTabs, TableSavedViewsMenuItems } from "./data-table-views";
import {
  DisplayMenu,
  DisplayRow,
  ListDisplaySectionsContext,
} from "./display-menu";
import { LedgerFilters } from "./ledger-filters";
import { useListQuery } from "./list-query-context";
import { ProblemWorklistStatus } from "./problem-worklist";

interface DataTableToolbarProps<TData extends RowData> {
  table: Table<TData>;
  /** Which entity this table lists — drives the saved-views menu, which
   *  renders nothing for an entity with no declared views. */
  entity?: Entity;
  /** Slot for additional content like summaries (e.g., "Value: $5,845.91") */
  additionalContent?: ReactNode;
  /** Primary actions (e.g., "Create New" button) */
  actions?: ReactNode;
  /** Floating bulk actions, rendered when rows are selected. */
  bulkActionBar?: ReactNode;
  /** Show desktop view options dropdown (column toggles) */
  showViewOptions?: boolean;
  className?: string;
  /** Previous-query rows remain visible while the next first page is loading. */
  isTransitioning?: boolean;
  /** Server-side facet count hints forwarded to the mounted filter controls. */
  filterOptionHints?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  /** Hoist the whole query tier into the stable page-workbench band. */
  portalWorkbenchUtilities?: boolean;
  /** Embedded relationship ledgers keep query tools but omit page-owned views. */
  variant?: "page" | "embedded";
  embeddedGroupLabel?: string;
  /** The row-height switch, shown as a row of the Display menu. */
  densityControl?: ReactNode;
  /**
   * Extra items appended to the page-mode `Actions ▾` menu, after a
   * separator — the caller's inspector toggle and grouped-list toggle, which
   * only `RTable` (the table owner) can construct. Ignored for `embedded`.
   */
  actionsMenuExtra?: ReactNode;
}

function SavedViewsSubmenu<TData extends RowData>({
  table,
  entity,
}: {
  table: Table<TData>;
  entity?: Entity;
}) {
  return (
    <DropdownMenuSubmenu>
      <DropdownMenuSubmenuTrigger>
        <SavedViewIcon />
        Saved views
        <ChevronRightIcon className="ml-auto" />
      </DropdownMenuSubmenuTrigger>
      <DropdownMenuSubmenuContent>
        <TableSavedViewsMenuItems table={table} entity={entity} />
      </DropdownMenuSubmenuContent>
    </DropdownMenuSubmenu>
  );
}

/**
 * The page-mode workbench's `Actions ▾`: saved views and list commands, plus
 * whatever the table owner (`RTable`) folds in through `extra` (inspector/grouped
 * toggles and the list's bulk verbs, disabled at rest). The live selection bar
 * floats below the table, leaving query tools available while rows are selected.
 */
function ActionsMenu<TData extends RowData>({
  table,
  entity,
  commands,
  extra,
}: {
  table: Table<TData>;
  entity?: Entity;
  commands?: ReactNode;
  extra?: ReactNode;
}) {
  const hasViews = viewsForEntity(useQueryClient(), entity).length > 0;
  if (!hasViews && !commands && !extra) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="h-(--input-height) shrink-0 text-sm"
          />
        }
      >
        Actions
        <ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {hasViews && <SavedViewsSubmenu table={table} entity={entity} />}
        {commands}
        {extra && (
          <>
            {(hasViews || commands) && <DropdownMenuSeparator />}
            {extra}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Copies the page URL: the list's view state (view, filters, sort, grouping)
 * lives in its search params. Views are declared; members save none.
 */
function CopyViewLink() {
  return (
    <Button
      variant="outline"
      size="icon"
      aria-label="Copy link"
      title="Copy link"
      className="size-(--input-height) shrink-0 text-muted-foreground hover:text-foreground"
      onClick={() =>
        void copyTextWithToast(window.location.href, "Link copied")
      }
    >
      <LinkIcon aria-hidden="true" />
    </Button>
  );
}

/**
 * The list's sort as one menu: "Sort by" over the sortable columns, then
 * "Order". Writes the same `sorting` state the column headers do; a cleared
 * sort falls back to the entity's declared default order.
 */
function SortMenu<TData extends RowData>({
  table,
  columns,
}: {
  table: Table<TData>;
  columns: ReturnType<typeof sortableFields>;
}) {
  const [active] = table.state.sorting;
  const activeColumn = columns.find((column) => column.id === active?.id);
  const label = activeColumn?.label ?? "Default";
  const date = activeColumn?.presentation?.valueType === "date";
  const OrderIcon = active?.desc ? SortDescendingIcon : SortAscendingIcon;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            aria-label={`Sort: ${label}${active ? (active.desc ? ", descending" : ", ascending") : ""}`}
            className="h-(--input-height) max-w-48 shrink-0 text-sm"
          />
        }
      >
        {active ? (
          <OrderIcon className="size-3.5" />
        ) : (
          <SortIcon className="size-3.5" />
        )}
        {label}
        {active
          ? ` · ${date ? (active.desc ? "newest" : "oldest") : active.desc ? "descending" : "ascending"}`
          : ""}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuGroup aria-label="Sort by">
          <DropdownMenuLabel>Sort by</DropdownMenuLabel>
          <DropdownMenuItem
            aria-current={active ? undefined : "true"}
            onClick={() => table.setSorting([])}
          >
            Default
            {!active && <CheckIcon className="ml-auto size-3.5" />}
          </DropdownMenuItem>
          {columns.map((column) => {
            const current = column.id === active?.id;
            return (
              <DropdownMenuItem
                key={column.id}
                title={column.presentation?.description ?? undefined}
                aria-current={current ? "true" : undefined}
                onClick={() =>
                  table.setSorting([
                    {
                      id: column.id,
                      desc: current ? active.desc : column.desc,
                    },
                  ])
                }
              >
                <FieldPresentationMark
                  meta={{ presentation: column.presentation }}
                />
                <span className="flex min-w-0 flex-col">
                  <span>{column.label}</span>
                  {column.presentation?.sort.supported &&
                    column.presentation.sort.description && (
                      <span className="text-xs text-muted-foreground">
                        {column.presentation.sort.description}
                      </span>
                    )}
                </span>
                {current && <CheckIcon className="ml-auto size-3.5" />}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
        {active && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label="Order">
              <DropdownMenuLabel>Order</DropdownMenuLabel>
              {(
                [
                  [false, "Ascending", SortAscendingIcon],
                  [true, "Descending", SortDescendingIcon],
                ] as const
              ).map(([desc, text, Icon]) => (
                <DropdownMenuItem
                  key={text}
                  aria-current={active.desc === desc ? "true" : undefined}
                  onClick={() => table.setSorting([{ id: active.id, desc }])}
                >
                  <Icon className="size-3.5" />
                  {text}
                  {active.desc === desc && (
                    <CheckIcon className="ml-auto size-3.5" />
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Group by over the table meta's choices; absent when it offers none. */
function GroupMenu<TData extends RowData>({
  table,
  label = "Group",
}: {
  table: Table<TData>;
  label?: string;
}) {
  const grouping = table.options.meta?.grouping;
  if (!grouping?.choices.length) return null;
  const active = grouping.choices.find(
    (choice) => choice.key === grouping.active,
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            className="h-(--input-height) text-sm"
            aria-label={`${label}: ${active?.label ?? "None"}`}
          />
        }
      >
        <RowsIcon className="size-3.5" />
        {active?.label ?? label}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => grouping.onChange(null)}>
          No grouping{!active && <CheckIcon className="ml-auto size-3.5" />}
        </DropdownMenuItem>
        {grouping.choices.map((choice) => (
          <DropdownMenuItem
            key={choice.key}
            disabled={Boolean(choice.reason)}
            onClick={() => grouping.onChange(choice.key)}
          >
            <AttributeIcon name={choice.icon} />
            <span>
              {choice.label}
              {choice.reason && (
                <span className="block text-xs text-muted-foreground">
                  {choice.reason}
                </span>
              )}
            </span>
            {active === choice && <CheckIcon className="ml-auto size-3.5" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The query tier: bulk slot plus the rest (problem status, filters,
 * `Actions ▾`, page actions) as ONE node — so `styles.css`'s
 * `:has([data-bulk-action-bar])` rule keeps swapping the whole tier for the
 * bulk bar regardless of whether this renders in place or portaled.
 */
function QueryTierFieldset<TData extends RowData>({
  actionsTarget,
  tabsTarget,
  table,
  entity,
  isTransitioning,
  isPage,
  embeddedGroupLabel,
  densityControl,
  problemStatus,
  additionalContent,
  filterOptionHints,
  showViewOptions,
  actionsMenuExtra,
  bulkActionBar,
  actions,
}: {
  table: Table<TData>;
  entity?: Entity;
  isTransitioning: boolean;
  isPage: boolean;
  embeddedGroupLabel?: string;
  densityControl?: ReactNode;
  actionsTarget: HTMLDivElement | null;
  tabsTarget: HTMLDivElement | null;
  problemStatus: ReactNode;
  additionalContent?: ReactNode;
  filterOptionHints?: DataTableToolbarProps<TData>["filterOptionHints"];
  showViewOptions: boolean;
  actionsMenuExtra?: ReactNode;
  bulkActionBar?: ReactNode;
  actions?: ReactNode;
}) {
  const listQuery = useListQuery(entity);
  const queryClient = useQueryClient();
  const ownSections = useContext(ListDisplaySectionsContext);
  const defaultSort = entity ? defaultSortFor(queryClient, entity) : undefined;
  const defaultDesc = entity
    ? defaultSortDirectionFor(queryClient, entity) !== "asc"
    : undefined;
  const defaultGroupKey =
    isPage && entity
      ? defaultListGroupBy(queryClient, entity)[0]?.key
      : undefined;
  const customized =
    isLiveTableLayoutCustomized(table) ||
    table.state.sorting.some(
      (sort) => sort.id !== defaultSort || sort.desc !== defaultDesc,
    ) ||
    (table.options.meta?.grouping?.active ?? undefined) !== defaultGroupKey;
  const sortColumns = sortableFields(table);
  const displaySections = listQuery?.displaySections ?? ownSections;
  const display =
    !isPage && !showViewOptions ? null : (
      <DisplayMenu
        customized={customized}
        hiddenColumnCount={
          table
            .getAllLeafColumns()
            .filter(
              (column) =>
                !isLockedColumn(column) &&
                column.getCanHide() &&
                !column.getIsVisible(),
            ).length
        }
        columns={
          showViewOptions ? <ColumnVisibilityList table={table} /> : undefined
        }
      >
        {displaySections}
        {sortColumns.length > 0 && (
          <DisplayRow label="Sort">
            <SortMenu table={table} columns={sortColumns} />
          </DisplayRow>
        )}
        {densityControl && (
          // Touch keeps the comfortable row, so the choice is desktop only.
          <div className="hidden md:pointer-fine:block">
            <DisplayRow label="Rows">{densityControl}</DisplayRow>
          </div>
        )}
      </DisplayMenu>
    );
  const menu = isPage ? (
    <fieldset disabled={isTransitioning}>
      <ActionsMenu
        table={table}
        entity={entity}
        commands={listQuery?.actionsMenuItems}
        extra={actionsMenuExtra}
      />
    </fieldset>
  ) : null;
  return (
    <>
      <fieldset disabled={isTransitioning} data-query-bulk className="contents">
        {bulkActionBar}
      </fieldset>
      <Row
        data-query-rest
        align="center"
        justify="end"
        gap="sm"
        wrap
        className={isPage ? "min-w-0 flex-1" : undefined}
      >
        {problemStatus}
        {additionalContent && (
          <fieldset disabled={isTransitioning} className="contents">
            {additionalContent}
          </fieldset>
        )}
        {!isPage && <GroupMenu table={table} label={embeddedGroupLabel} />}
        {/* A 12rem basis wraps the filters onto their own row on a narrow
            pane instead of squeezing their chips under the controls. An
            embedded search stays a control's width beside its table's tools. */}
        <div
          className={cn(
            "min-w-0",
            isPage ? "flex-[1_1_12rem]" : "ms-auto max-w-80 flex-[1_1_15rem]",
          )}
        >
          <LedgerFilters
            table={table}
            entity={entity}
            workbench={isPage}
            optionHints={filterOptionHints}
          />
        </div>
        {isPage && listQuery?.groupControl}
        {display}
        {isPage && <CopyViewLink />}
        {isPage && tabsTarget
          ? createPortal(
              <SavedViewTabs table={table} entity={entity} />,
              tabsTarget,
            )
          : null}
        {actionsTarget ? createPortal(menu, actionsTarget) : menu}
        {actions && (
          <fieldset disabled={isTransitioning} className="contents">
            {actions}
          </fieldset>
        )}
      </Row>
    </>
  );
}

export function DataTableToolbar<TData extends RowData>({
  table,
  entity,
  additionalContent,
  actions,
  bulkActionBar,
  showViewOptions = true,
  className,
  isTransitioning = false,
  filterOptionHints,
  portalWorkbenchUtilities = false,
  variant = "page",
  embeddedGroupLabel,
  densityControl,
  actionsMenuExtra,
}: DataTableToolbarProps<TData>) {
  const workbenchTarget = usePageWorkbenchTarget();
  const isWorkbenchPage = usePageWorkbench();
  const hydrated = useHydrated();
  const isPage = variant === "page";
  // Discover all three slots together so the saved views and actions are
  // already in the header when the table measures its remaining height.
  const actionsTarget = usePageWorkbenchTarget("actions", isPage);
  const tabsTarget = usePageWorkbenchTarget("tabs", isPage);
  const shouldPortal = portalWorkbenchUtilities && workbenchTarget !== null;

  const problemStatus = entity && (
    <ProblemWorklistStatus
      entity={entity}
      filters={table.state.columnFilters}
      sorting={table.state.sorting}
    />
  );
  const fieldset = (
    <QueryTierFieldset
      actionsTarget={actionsTarget}
      tabsTarget={tabsTarget}
      table={table}
      entity={entity}
      isTransitioning={isTransitioning}
      isPage={isPage}
      embeddedGroupLabel={embeddedGroupLabel}
      densityControl={densityControl}
      problemStatus={problemStatus}
      additionalContent={additionalContent}
      filterOptionHints={filterOptionHints}
      showViewOptions={showViewOptions}
      actionsMenuExtra={actionsMenuExtra}
      bulkActionBar={bulkActionBar}
      actions={actions}
    />
  );

  // Before hydration the band's slots cannot be found. Rendering the toolbar in
  // place then moving it pushed the table down by a row and back on every load.
  if (portalWorkbenchUtilities && !hydrated) return null;
  // Client navigation is already hydrated, but the header ref is still
  // pending on the first commit. A workbench always supplies its own slot.
  if (portalWorkbenchUtilities && isWorkbenchPage && !workbenchTarget)
    return null;

  if (shouldPortal) {
    return createPortal(
      <div className="contents">{fieldset}</div>,
      workbenchTarget,
    );
  }

  return (
    <Toolbar
      label="Table tools"
      data-toolbar-variant={variant}
      className={cn(
        "flex min-w-0 flex-wrap items-center bg-card px-2 py-1 [&>div]:w-full [&>div>div:last-child]:flex-1",
        variant === "embedded" ? "min-h-8 gap-1" : "min-h-10 gap-2",
        className,
      )}
      end={<div className="min-w-0 flex-1">{fieldset}</div>}
    />
  );
}
