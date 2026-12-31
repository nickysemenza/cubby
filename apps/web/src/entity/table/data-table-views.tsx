import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { ListGroupBy } from "@cubby/schemas/pagination";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { useEffect, useState } from "react";

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { type ListEntity, listEntities } from "~/entity/model/list-contracts";
import {
  isViewActive,
  type ViewDefinition,
  viewsForEntity,
} from "~/entity/model/view-manifest";
import { useViewCounts } from "~/entity/table/list-query-context";
import {
  useOverflowFade,
  OVERFLOW_FADE_X,
} from "~/lib/hooks/use-overflow-fade";
import { useSlidingIndicator } from "~/lib/hooks/use-sliding-indicator";
import { formatCount } from "~/lib/number-format";
import { applyColumnLayout } from "~/ui/data-ink/table/column-layout";
import type { CubbyTable as Table } from "~/ui/data-ink/table/table-features";
import { Picker } from "~/ui/forms/picker";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { SavedViewIcon } from "~/ui/icons/saved-view.gen";
import { Button, buttonVariants } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Stack } from "~/ui/surfaces/stack";

interface DataTableViewsProps<TData extends RowData> {
  table: Table<TData>;
  entity: Entity | undefined;
}

/** A view's exact declared layout — see `ViewDefinition["layout"]`. */
type SavedLayout = NonNullable<ViewDefinition["layout"]>;

interface SavedViewsMenuProps {
  entity: Entity | undefined;
  columnFilters: ReadonlyArray<{ id: string; value: unknown }>;
  sorting: ReadonlyArray<{ id: string; desc: boolean }>;
  onApplyFilters: (filters: ViewDefinition["filters"]) => void;
  onApplySort: (sort: NonNullable<ViewDefinition["sort"]>) => void;
  onResetPage?: () => void;
  /** Tables apply exact layouts; dashboard/card consumers simply omit it. */
  onApplyLayout?: (layout: SavedLayout) => void;
  /** Sets the presentation and ordered grouping supplied by a declared view. */
  onApplyListSearch?: (patch: {
    view?: string;
    groupBy?: ListGroupBy[];
  }) => void;
}

/**
 * Applies a declared view's exact layout onto live table state.
 *
 * A view's layout is source-controlled (`view-manifest.ts`), not user input —
 * trust a non-empty slice as-is, falling back to the table's own computed
 * default for whichever slice the view leaves empty. `applyColumnLayout`
 * still guards the one invariant a view author could get wrong: the
 * row-actions menu never leaves the trailing edge.
 */
function applyTableLayout<TData extends RowData>(
  table: Table<TData>,
  savedLayout: SavedLayout,
) {
  const defaults = table.options.meta?.defaultLayout;
  if (!defaults) return;
  const { columnOrder, columnPinning, columnSizing } = savedLayout;
  applyColumnLayout(
    table,
    {
      columnOrder: columnOrder.length > 0 ? columnOrder : defaults.columnOrder,
      columnPinning: {
        start:
          columnPinning.start.length > 0
            ? columnPinning.start
            : defaults.columnPinning.start,
        end:
          columnPinning.end.length > 0
            ? columnPinning.end
            : defaults.columnPinning.end,
      },
      columnVisibility: {
        ...defaults.columnVisibility,
        ...savedLayout.columnVisibility,
      },
      columnSizing:
        Object.keys(columnSizing).length > 0
          ? columnSizing
          : defaults.columnSizing,
    },
    Object.keys(savedLayout.columnVisibility).length === 0,
  );
}

/**
 * The same table-backed saved views, as bare menu items rather than a
 * standalone trigger — the `Actions ▾` menu (`data-table-toolbar.tsx`)
 * nests this inside its own `Saved views ▸` submenu.
 */
export function TableSavedViewsMenuItems<TData extends RowData>({
  table,
  entity,
}: DataTableViewsProps<TData>) {
  const appliers = useTableViewAppliers(table);
  const { columnFilters, sorting } = table.state;

  return (
    <SavedViewsMenuItems
      entity={entity}
      columnFilters={columnFilters}
      sorting={sorting}
      {...appliers}
    />
  );
}

type ViewAppliers = Pick<
  SavedViewsMenuProps,
  | "onApplyFilters"
  | "onApplySort"
  | "onApplyLayout"
  | "onApplyListSearch"
  | "onResetPage"
>;

/** How a table applies a declared view: its live state and the list URL. */
function useTableViewAppliers<TData extends RowData>(
  table: Table<TData>,
): ViewAppliers {
  const navigate = useNavigate();
  return {
    onApplyFilters: (filters) => table.setColumnFilters(filters),
    onApplySort: (sort) => table.setSorting(sort),
    onApplyLayout: (savedLayout) => applyTableLayout(table, savedLayout),
    onApplyListSearch: (patch) =>
      // SAFETY: as in `useListSearch`, route-specific search keys are erased;
      // every generated index route validates `view` and `groupBy`.
      void navigate({
        search: (previous: ListSearch) => ({ ...previous, ...patch }),
      } as never),
    onResetPage: () => table.setPageIndex(0),
  };
}

const EMPTY_SAVED_LAYOUT: SavedLayout = {
  columnOrder: [],
  columnPinning: { start: [], end: [] },
  columnSizing: {},
  columnVisibility: {},
};

/** Sets a declared view's filters, sort, layout, list view and grouping. */
function applyView(
  view: ViewDefinition,
  {
    onApplyFilters,
    onApplySort,
    onApplyLayout,
    onApplyListSearch,
    onResetPage,
  }: ViewAppliers,
) {
  onApplyFilters(view.filters);
  if (view.sort) onApplySort(view.sort);
  // Layout does not participate in active-state matching: manual column
  // adjustments keep the view checked while its filter/sort contract holds.
  // Switching to a view without a curated layout restores table defaults so
  // columns hidden by the previous tab (e.g. Owner on Wardrobe) come back.
  onApplyLayout?.(view.layout ?? EMPTY_SAVED_LAYOUT);
  // Like layout, the list view and grouping stay out of active-state
  // matching; a view that declares neither leaves them as they are.
  const listSearch = {
    ...(view.view ? { view: view.view } : {}),
    ...(view.groupBy ? { groupBy: view.groupBy } : {}),
    ...(view.share ? { share: view.share } : {}),
  };
  if (Object.keys(listSearch).length > 0) onApplyListSearch?.(listSearch);
  onResetPage?.();
}

const isListEntity = (entity: Entity | undefined): entity is ListEntity =>
  listEntities.some((candidate) => candidate === entity);

/** One tab under a list title: a view preset and its server count. */
interface ViewTab {
  key: string;
  label: string;
  count: number | undefined;
  unresolvedCount?: number;
  active: boolean;
  onSelect: () => void;
  description?: string;
}

/** View presets as line tabs under a list title, each with its count. */
function ViewTabs({
  tabs,
  label = "Saved views",
  onRequestCounts,
}: {
  tabs: readonly ViewTab[];
  label?: string;
  onRequestCounts?: () => void;
}) {
  const { containerRef, indicatorRef } = useSlidingIndicator<HTMLElement>(
    tabs.find((tab) => tab.active)?.key,
    { scrollActiveIntoView: true },
  );
  const [overflows, setOverflows] = useState(false);
  const [open, setOpen] = useState(false);
  useOverflowFade(containerRef);
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const measure = () => setOverflows(node.scrollWidth > node.clientWidth + 2);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const child of node.children) observer.observe(child);
    return () => observer.disconnect();
  }, [containerRef, tabs]);
  return (
    <div className="flex min-w-0 items-stretch gap-1">
      <nav
        aria-label={label}
        onPointerEnter={onRequestCounts}
        onPointerDown={onRequestCounts}
        onFocusCapture={onRequestCounts}
        ref={containerRef}
        className={cn(
          "relative flex min-w-0 flex-1 [scrollbar-width:none] items-stretch gap-0.5 overflow-x-auto overscroll-x-contain",
          OVERFLOW_FADE_X,
        )}
      >
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            aria-pressed={tab.active}
            title={
              (tab.unresolvedCount ?? 0) > 0
                ? `${tab.description ? `${tab.description}. ` : ""}Count incomplete: ${countLabel(tab.count ?? 0, "matched record")}; ${countLabel(tab.unresolvedCount ?? 0, "pending record")}.`
                : tab.description
            }
            data-indicator-active={tab.active ? "" : undefined}
            onClick={tab.onSelect}
            className={cn(
              "-mb-px flex min-h-8 shrink-0 items-center gap-1.5 border-b-2 px-2.5 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11",
              tab.active
                ? "border-transparent text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
            {tab.count !== undefined && (
              <span className="text-pill font-mono font-normal text-muted-foreground tabular-nums">
                {formatCount(tab.count)}
                {(tab.unresolvedCount ?? 0) > 0 && (
                  <span className="sr-only">
                    ; count incomplete,{" "}
                    {countLabel(tab.unresolvedCount ?? 0, "pending record")}
                  </span>
                )}
              </span>
            )}
          </button>
        ))}
        <span
          ref={indicatorRef}
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 left-0 h-0.5 w-(--indicator-w) translate-x-(--indicator-x) bg-foreground data-armed:transition-[translate,width] data-armed:duration-(--brand-motion-standard) data-armed:ease-move"
        />
      </nav>
      {overflows && tabs.length > 1 ? (
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (next) onRequestCounts?.();
          }}
        >
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                aria-label={`All ${label.toLowerCase()}`}
                className="shrink-0 gap-1 self-center text-xs text-muted-foreground hover:text-foreground"
              />
            }
          >
            All views ({tabs.length})
            <ChevronDownIcon className="size-3" aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="max-h-(--available-height) w-72 p-1"
          >
            <Picker
              presentation="inline"
              label={label}
              options={tabs.map((tab) => ({
                value: tab.key,
                label: tab.label,
                hint:
                  tab.count === undefined ? undefined : formatCount(tab.count),
              }))}
              value={tabs.find((tab) => tab.active)?.key ?? null}
              onValueChange={(key) => {
                if (key === null) return;
                setOpen(false);
                tabs.find((tab) => tab.key === key)?.onSelect();
              }}
            />
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}

/**
 * The entity's declared saved views as tabs under the list title, each with
 * its count, "All" first. The active tab is the view whose filters the list
 * holds; any other filter state leaves no tab selected. Absent when the
 * entity declares no views.
 */
export function SavedViewTabs<TData extends RowData>({
  table,
  entity,
}: DataTableViewsProps<TData>) {
  const appliers = useTableViewAppliers(table);
  const views = viewsForEntity(useQueryClient(), entity);
  const [countsRequested, setCountsRequested] = useState(false);
  const { total, counts, unresolvedCounts } = useViewCounts(
    isListEntity(entity) ? entity : undefined,
    countsRequested && views.length > 0,
  );
  if (views.length === 0) return null;
  const { columnFilters, sorting } = table.state;
  // Filters alone select a tab: a re-sorted view is still that view.
  const activeView = views.find((view) =>
    isViewActive(view, columnFilters, view.sort ?? sorting),
  );
  const researchEntity =
    activeView?.id === "research-queue"
      ? shortcodeEntities.find((candidate) => candidate === entity)
      : undefined;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2">
      <div className="min-w-0 flex-auto">
        <ViewTabs
          onRequestCounts={() => setCountsRequested(true)}
          tabs={[
            {
              key: "all",
              label: "All",
              count: total,
              active: activeView === undefined && columnFilters.length === 0,
              onSelect: () => {
                appliers.onApplyFilters([]);
                appliers.onApplyLayout?.(EMPTY_SAVED_LAYOUT);
                appliers.onResetPage?.();
              },
            },
            ...views.map((view) => ({
              key: view.id,
              label: view.label,
              count: counts.get(view.id),
              unresolvedCount: unresolvedCounts.get(view.id),
              active: view === activeView,
              onSelect: () => applyView(view, appliers),
              description: view.description,
            })),
          ]}
        />
      </div>
      {researchEntity && (
        <Link
          to="/work/research"
          search={{ entity: researchEntity }}
          className={buttonVariants({ variant: "ghost", size: "sm" })}
        >
          Open in Work
        </Link>
      )}
    </div>
  );
}

/** The saved-view rows shared by the standalone menu and the `Actions ▾` submenu. */
function SavedViewsMenuItems({
  entity,
  columnFilters,
  sorting,
  ...appliers
}: SavedViewsMenuProps) {
  const views = viewsForEntity(useQueryClient(), entity);
  if (views.length === 0) return null;

  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>Saved views</DropdownMenuLabel>
      {views.map((view) => {
        const active = isViewActive(view, columnFilters, sorting);
        return (
          <DropdownMenuItem
            key={view.id}
            onClick={() => applyView(view, appliers)}
          >
            <CheckIcon
              className={active ? "size-3.5" : "size-3.5 text-transparent"}
            />
            <Stack gap="tight">
              <span>{view.label}</span>
              <span className="text-xs text-muted-foreground">
                {view.description}
              </span>
            </Stack>
          </DropdownMenuItem>
        );
      })}
    </DropdownMenuGroup>
  );
}

/** Saved-view chooser decoupled from TanStack so dashboards can share it. */
export function SavedViewsMenu(props: SavedViewsMenuProps) {
  if (viewsForEntity(useQueryClient(), props.entity).length === 0) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="default"
            className="text-muted-foreground hover:text-foreground"
          />
        }
      >
        <SavedViewIcon className="size-3.5" />
        Saved views
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[240px]">
        <SavedViewsMenuItems {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
