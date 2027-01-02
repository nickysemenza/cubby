import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { EntityBoardListView } from "@cubby/schemas/entity-definitions/presentation-types";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { ListGroupBy } from "@cubby/schemas/pagination";
import {
  DndContext,
  rectIntersection,
  useDraggable,
  useDroppable,
  type DragEndEvent,
} from "@dnd-kit/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { renderCompactFieldValue } from "~/entity/display/entity-display";
import { useReportCommands } from "~/entity/entity-detail/report-commands";
import { entityListFor } from "~/entity/entity-list";
import {
  getEntityFilters,
  manifestFilterFields,
} from "~/entity/filter-manifest";
import { useDeferredReferenceFilterOptions } from "~/entity/hooks/use-deferred-reference-filter-options";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { useEntityMetadata } from "~/entity/metadata";
import {
  type ListEntity,
  parseEntityListInput,
  entityListParamsFromParsed,
} from "~/entity/model/list-contracts";
import { usePageWorkbenchTarget } from "~/entity/page/page";
import { EntityEmptyState } from "~/entity/table/entity-empty-states";
import { useTableState } from "~/entity/table/use-table-state";
import { useHydratedLoading } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  filterStateToBarFilters,
  type FilterBarField,
} from "~/ui/data-ink/table/filter-bar-core";
import { useFilterBarDraft } from "~/ui/data-ink/table/use-filter-bar-draft";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { Picker } from "~/ui/forms/picker";
import { useCubbyDndSensors } from "~/ui/forms/sensors";
import { DragHandleIcon } from "~/ui/icons/drag-handle.gen";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { MoveUpIcon } from "~/ui/icons/move-up.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "~/ui/primitives/dropdown-menu";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";
import { Panel } from "~/ui/surfaces/panel";

import { GroupLabelsProvider, GroupValueLabel } from "../group-value-label";
import { listGroupBy } from "../list-grouping";
import type { ListSlotProps } from "../list-slot-types";
import {
  boardGroups,
  boardGroupPage,
  boardMoveRequest,
  boardDropBefore,
  type BoardFilters,
  type BoardRow,
  type BoardGroup,
} from "./board-plan";

type BoardEntity = ListEntity & BrowserRoutedEntity;
type Destination = { key: string; before?: string; rows: BoardRow[] };
type GroupPageOptions = (
  group: BoardGroup,
  page: number,
) => ReturnType<typeof boardQuery>;

const GROUPS_PER_PAGE = 12;

function clampedPage(page: number, count: number, pageSize: number) {
  return Math.min(page, Math.max(0, Math.ceil(count / pageSize) - 1));
}

function boardQuery(
  entity: ListEntity,
  input: {
    filters: BoardFilters;
    pagination: { pageIndex: number; pageSize: number };
    groupBy?: ListGroupBy[];
    sort?: { orderBy: string; direction: "asc" | "desc" }[];
  },
) {
  const parsed = parseEntityListInput(entity, {
    ...input,
    entity,
    includeCount: Boolean(input.groupBy?.length),
  });
  return entityListFor(entity).queryOptions(
    entityListParamsFromParsed(entity, parsed),
  );
}

export function EntityBoard({
  entity,
  view,
  search,
  navigate,
}: ListSlotProps & { entity: BoardEntity; view: EntityBoardListView }) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const choices = useMemo(
    () =>
      metadata.listFields.grouping.filter(
        (choice) =>
          view.groupings.includes(choice.key) &&
          choice.reason === null &&
          choice.filter,
      ),
    [metadata, view],
  );
  const choice =
    choices.find((choice) => choice.key === listGroupBy(search)?.[0]?.key) ??
    choices.find((choice) => choice.key === view.groupBy);
  if (!choice?.filter)
    throw new Error(
      `Board ${entity}.${view.id} has no usable declared grouping`,
    );
  const groupFilter = choice.filter;
  const specs = getEntityFilters(queryClient, entity);
  const primarySearch = metadata.summary.primarySearch;
  const initialFilter = useMemo(
    () => metadata.summary.list.initialFilter.map((filter) => ({ ...filter })),
    [metadata],
  );
  const table = useTableState({
    initialSort: metadata.sort.default,
    initialSortDesc: metadata.sort.direction === "desc",
    filterSpecs: specs,
    primarySearch,
    initialFilter,
    urlSync: true,
    syncPaginationToUrl: false,
  });
  const referenceOptions = useDeferredReferenceFilterOptions(entity);
  const fields = useMemo<FilterBarField[]>(() => {
    const declared = manifestFilterFields(specs, referenceOptions);
    return primarySearch
      ? [
          {
            key: primarySearch.key,
            label: "Search",
            type: "text",
            placeholder: primarySearch.placeholder,
          },
          ...declared.filter((field) => field.key !== primarySearch.key),
        ]
      : declared;
  }, [specs, referenceOptions, primarySearch]);
  const externalFilters = useMemo(
    () => filterStateToBarFilters(table.columnFilters, fields),
    [table.columnFilters, fields],
  );
  const { draftFilters, handleChange } = useFilterBarDraft({
    externalFilters,
    fields,
    commit: table.setColumnFilters,
  });
  const filters = {
    ...buildFiltersFromManifest(
      specs,
      filterGetterFromColumnFilters(table.columnFilters),
    ),
    ...(primarySearch &&
    !specs.some((spec) => spec.columnId === primarySearch.key)
      ? { [primarySearch.key]: table.getColumnFilter(primarySearch.key) }
      : {}),
    ...view.filters,
  };
  const queryInput = {
    filters,
    pagination: { pageIndex: 0, pageSize: 1 },
    groupBy: [{ key: choice.key }],
  };
  const query = useQuery(boardQuery(entity, queryInput));
  const loading = useHydratedLoading(query.isLoading);
  const commands = useReportCommands();
  const sensors = useCubbyDndSensors({
    pointerDistance: 4,
    touchDelay: 250,
    touchTolerance: 8,
    keyboardCoordinates: null,
  });
  const summaries = query.data?.meta.groups ?? [];
  const roster =
    choice.value && "options" in choice.value ? choice.value.options : null;
  const groups = boardGroups(summaries, roster, {
    noValue: groupFilter.noValue,
    noValueLabel: choice.noValueLabel,
  });
  const [requestedGroupPage, setGroupPage] = useState(0);
  const groupPage = clampedPage(
    requestedGroupPage,
    groups.length,
    GROUPS_PER_PAGE,
  );
  const visibleGroups = groups.slice(
    groupPage * GROUPS_PER_PAGE,
    (groupPage + 1) * GROUPS_PER_PAGE,
  );
  const options = useMemo(
    () =>
      choices.map((choice) => ({
        value: choice.key,
        label: choice.label,
        icon: <AttributeIcon name={choice.icon} />,
      })),
    [choices],
  );
  const spec = specs.find((spec) => spec.columnId === groupFilter.columnId);
  const field = spec?.field ?? groupFilter.columnId;
  // A view without a reorder operation moves a card by writing the grouped field
  // through the entity's ordinary update: no manual order, no second write path.
  const saveField = useEntityFieldSave(entity);
  const [saving, setSaving] = useState(false);
  const pending = commands.pending || saving;
  const canMove = Boolean(view.reorder || saveField);
  const move = (id: string, destination: Destination) => {
    if (pending) return;
    if (!view.reorder) {
      if (!saveField) return;
      setSaving(true);
      void saveField(
        { id },
        field,
        destination.key === FILTER_NONE ? null : destination.key,
      )
        .catch(showErrorToast)
        .finally(() => setSaving(false));
      return;
    }
    void commands.run({
      kind: "operation",
      operation: view.reorder.operation,
      body: boardMoveRequest(
        destination.rows,
        id,
        destination.before,
        choice.key,
        destination.key,
      ),
    });
  };
  const groupPageOptions: GroupPageOptions = (group, page) => {
    const input = boardGroupPage(
      view,
      filters,
      choice.key,
      field,
      group.key,
      page,
    );
    const scopedFilters = { ...input.filters };
    delete scopedFilters[field];
    const groupFilters = buildFiltersFromManifest(specs, (column) =>
      column === groupFilter.columnId ? [group.key] : undefined,
    );
    return boardQuery(entity, {
      ...input,
      filters: { ...scopedFilters, ...groupFilters },
    });
  };
  const moveToGroup = async (id: string, key: string) => {
    const targetGroup = groups.find((group) => group.key === key);
    if (!targetGroup) return;
    if (!view.reorder) {
      move(id, { key, rows: [] });
      return;
    }
    try {
      const target = await queryClient.fetchQuery(
        groupPageOptions(targetGroup, 0),
      );
      move(id, { key, rows: target.items, before: target.items[0]?.id });
    } catch (error) {
      showErrorToast(error);
    }
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const target = over?.data.current;
    if (typeof active.id !== "string" || target?.board !== view.id) return;
    const destination: Destination = target.destination;
    if (destination.before === active.id) return;
    if (!view.reorder) {
      // Only a change of group writes; this board has no order within one.
      if (active.data.current?.groupKey !== destination.key)
        move(active.id, destination);
      return;
    }
    const rect = active.rect.current.translated;
    if (destination.before && rect && over) {
      const side =
        rect.top + rect.height / 2 > over.rect.top + over.rect.height / 2
          ? "bottom"
          : "top";
      move(active.id, {
        ...destination,
        before: boardDropBefore(destination.rows, destination.before, side),
      });
    } else move(active.id, destination);
  };
  const utilitiesTarget = usePageWorkbenchTarget();
  const tools = (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      <FilterBar
        filters={draftFilters}
        fields={fields}
        onChange={handleChange}
        searchKey={primarySearch?.key}
        searchPlaceholder={primarySearch?.placeholder}
        className="min-w-0 flex-1 basis-48"
      />
      {options.length > 1 && (
        <Picker
          label="Board grouping"
          options={options}
          value={choice.key}
          onValueChange={(groupBy) => {
            setGroupPage(0);
            navigate({ groupBy: groupBy ? [{ key: groupBy }] : undefined });
          }}
        />
      )}
    </div>
  );
  return (
    <div className="min-w-0 space-y-2">
      {/* The same band every list keeps its query tools in. */}
      {utilitiesTarget ? createPortal(tools, utilitiesTarget) : tools}
      {query.error && (
        <QueryError
          query={query}
          title={metadata.summary.plural ?? undefined}
        />
      )}
      {loading ? (
        <ListLoadingSkeleton label="Loading board…" />
      ) : query.data && groups.length === 0 ? (
        <EntityEmptyState
          entity={entity}
          isFiltered={
            draftFilters.length > 0 ||
            Object.entries(search).some(
              ([key, value]) =>
                key !== "view" && key !== "groupBy" && value !== undefined,
            )
          }
          onClearFilters={() =>
            navigate(
              Object.fromEntries(
                Object.keys(search)
                  .filter((key) => key !== "view")
                  .map((key) => [key, undefined]),
              ),
            )
          }
        />
      ) : (
        <GroupLabelsProvider
          grouping={metadata.listFields.grouping}
          groupBy={[{ key: choice.key }]}
          groups={visibleGroups.map((group) => ({ path: [group.key] }))}
        >
          <DndContext
            sensors={sensors}
            onDragEnd={onDragEnd}
            collisionDetection={rectIntersection}
          >
            <div className="flex max-w-full items-start gap-2 overflow-x-auto pb-2">
              {visibleGroups.map((group) => (
                <BoardGroup
                  key={`${JSON.stringify(queryInput.filters)}:${choice.key}:${group.key}`}
                  entity={entity}
                  view={view}
                  group={group}
                  groupBy={choice.key}
                  filterField={field}
                  groupPageOptions={groupPageOptions}
                  groups={groups}
                  move={move}
                  moveToGroup={moveToGroup}
                  pending={pending}
                  canMove={canMove}
                  acceptsNoValue={groupFilter.noValue}
                />
              ))}
            </div>
          </DndContext>
        </GroupLabelsProvider>
      )}
      {groups.length > GROUPS_PER_PAGE && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            disabled={groupPage === 0}
            onClick={() => setGroupPage(groupPage - 1)}
          >
            Previous groups
          </Button>
          <span className="text-xs text-muted-foreground tabular-nums">
            Groups {formatCount(groupPage * GROUPS_PER_PAGE + 1)}–
            {formatCount(
              Math.min((groupPage + 1) * GROUPS_PER_PAGE, groups.length),
            )}{" "}
            of {formatCount(groups.length)}
          </span>
          <Button
            variant="ghost"
            disabled={(groupPage + 1) * GROUPS_PER_PAGE >= groups.length}
            onClick={() => setGroupPage(groupPage + 1)}
          >
            Next groups
          </Button>
        </div>
      )}
    </div>
  );
}

function BoardGroup({
  entity,
  view,
  group,
  groupBy,
  filterField,
  groupPageOptions,
  groups,
  move,
  moveToGroup,
  pending,
  canMove,
  acceptsNoValue,
}: {
  entity: BoardEntity;
  view: EntityBoardListView;
  group: BoardGroup;
  groupBy: string;
  filterField: string;
  groupPageOptions: GroupPageOptions;
  groups: BoardGroup[];
  move: (id: string, destination: Destination) => void;
  moveToGroup: (id: string, key: string) => Promise<void>;
  pending: boolean;
  canMove: boolean;
  acceptsNoValue: boolean;
}) {
  const metadata = useEntityMetadata(entity);
  const [requestedPage, setPage] = useState(0);
  const page = clampedPage(requestedPage, group.count, view.pageSize);
  const query = useQuery({
    ...groupPageOptions(group, page),
    enabled: group.count > 0,
  });
  const rows: BoardRow[] = query.data?.items ?? [];
  const loading = useHydratedLoading(query.isLoading);
  const destination = { key: group.key, rows };
  const acceptsPlacement = group.key !== FILTER_NONE || acceptsNoValue;
  const drop = useDroppable({
    id: `group:${group.key}`,
    data: { board: view.id, destination },
    disabled: pending || !canMove || !acceptsPlacement,
  });
  const capped = view.caps.some(
    (cap) => cap.field === groupBy && cap.value === group.key,
  );
  return (
    <section
      ref={drop.setNodeRef}
      aria-label={group.label}
      className="w-60 shrink-0 rounded-sheet border border-border bg-tray p-1.5"
    >
      <h2 className="flex h-(--table-row-height) items-center justify-between gap-2 px-1 text-xs font-medium">
        <GroupValueLabel depth={0} value={group.key} label={group.label} />
        <span className="font-normal text-muted-foreground tabular-nums">
          {formatCount(group.count)}
        </span>
      </h2>
      {query.error && <QueryError query={query} title={group.label} />}
      {loading ? (
        <ListLoadingSkeleton label={`Loading ${group.label}…`} count={3} />
      ) : (
        rows.map((row, index) => (
          <BoardCard
            key={row.id}
            entity={entity}
            view={view}
            row={row}
            destination={{ ...destination, before: row.id }}
            groupKey={group.key}
            groupField={filterField}
            disabled={pending}
            canMove={canMove}
            manualOrder={Boolean(view.reorder) && !capped && acceptsPlacement}
            menu={
              canMove ? (
                <LazyMoreMenu
                  size="icon-xs"
                  disabled={pending}
                  aria-label={`Move ${String(row[metadata.summary.titleField] ?? row.id)}`}
                  className="shrink-0 opacity-0 group-focus-within/card:opacity-100 group-hover/card:opacity-100 data-[popup-open]:opacity-100 pointer-coarse:opacity-100"
                  contentClassName="w-auto min-w-40"
                  items={() => (
                    <>
                      {view.reorder && !capped && acceptsPlacement && (
                        <>
                          <DropdownMenuItem
                            disabled={index === 0}
                            onClick={() =>
                              move(row.id, {
                                ...destination,
                                before: rows[index - 1]?.id,
                              })
                            }
                          >
                            <MoveUpIcon aria-hidden />
                            Earlier
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={index === rows.length - 1}
                            onClick={() =>
                              move(row.id, {
                                ...destination,
                                before: rows[index + 2]?.id,
                              })
                            }
                          >
                            <MoveDownIcon aria-hidden />
                            Later
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                        </>
                      )}
                      <DropdownMenuGroup>
                        <DropdownMenuLabel>Move to</DropdownMenuLabel>
                        {groups
                          .filter(
                            (candidate) =>
                              candidate.key !== group.key &&
                              (candidate.key !== FILTER_NONE || acceptsNoValue),
                          )
                          .map((candidate) => (
                            <DropdownMenuItem
                              key={candidate.key}
                              onClick={() =>
                                void moveToGroup(row.id, candidate.key)
                              }
                            >
                              <TransferIcon aria-hidden />
                              {candidate.label}
                            </DropdownMenuItem>
                          ))}
                      </DropdownMenuGroup>
                    </>
                  )}
                />
              ) : null
            }
          />
        ))
      )}
      {!query.isLoading && rows.length === 0 && !query.error && (
        <Description size="xs" className="px-1 py-0.5">
          No records
        </Description>
      )}
      {/* One page needs no pager; a capped group says how much it shows. */}
      {(capped ? group.count > rows.length : group.count > view.pageSize) && (
        <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
          <span>
            {capped
              ? `${formatCount(rows.length)} of ${formatCount(group.count)} shown`
              : `Page ${page + 1}`}
          </span>
          {!capped && (
            <div className="flex gap-1">
              <Button
                size="xs"
                variant="ghost"
                aria-label={`Previous page in ${group.label}`}
                disabled={page === 0 || query.isFetching}
                onClick={() => setPage(page - 1)}
              >
                Previous
              </Button>
              <Button
                size="xs"
                variant="ghost"
                aria-label={`Next page in ${group.label}`}
                disabled={
                  (page + 1) * view.pageSize >= group.count || query.isFetching
                }
                onClick={() => setPage(page + 1)}
              >
                Next
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function BoardCard({
  entity,
  view,
  row,
  destination,
  groupKey,
  groupField,
  disabled,
  canMove,
  manualOrder,
  menu,
}: {
  entity: BoardEntity;
  view: EntityBoardListView;
  row: BoardRow;
  destination: Destination;
  groupKey: string;
  /** The field the column already states; a card does not repeat it. */
  groupField: string;
  disabled: boolean;
  canMove: boolean;
  manualOrder: boolean;
  menu: ReactNode;
}) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const rawTitle = row[metadata.summary.titleField];
  const cardTitle = typeof rawTitle === "string" ? rawTitle : undefined;
  const drag = useDraggable({
    id: row.id,
    data: { groupKey },
    disabled: disabled || !canMove,
  });
  const drop = useDroppable({
    id: `card:${row.id}`,
    data: { board: view.id, destination },
    disabled: disabled || !manualOrder,
  });
  return (
    <Panel
      tone="default"
      flush
      render={
        <article
          ref={(node) => {
            drop.setNodeRef(node);
            drag.setNodeRef(node);
          }}
        />
      }
      style={
        drag.transform
          ? {
              transform: `translate3d(${drag.transform.x}px, ${drag.transform.y}px, 0)`,
            }
          : undefined
      }
      className={cn(
        "group/card mb-1 px-1.5 py-1 text-sm",
        drag.isDragging && "relative z-10 opacity-80",
      )}
    >
      <div className="flex min-h-(--control-height-xs) items-center gap-1">
        {canMove && (
          <button
            type="button"
            ref={drag.setActivatorNodeRef}
            {...drag.listeners}
            {...drag.attributes}
            tabIndex={-1}
            aria-hidden="true"
            className="-ml-0.5 flex min-h-11 shrink-0 cursor-grab touch-none items-center text-muted-foreground opacity-40 group-hover/card:opacity-100 active:cursor-grabbing md:min-h-(--control-height-xs)"
          >
            <DragHandleIcon aria-hidden="true" className="size-3" />
          </button>
        )}
        <span className="min-w-0 flex-1 truncate">
          {/* The dense form holds a long name to the card's one line. */}
          <DenseCellContext value={{ linksTo: null }}>
            <EntityRefLink entity={entity} id={row.id} name={cardTitle} />
          </DenseCellContext>
        </span>
        {menu}
      </div>
      <dl className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-3.5 text-xs">
        {view.cardFields
          .filter((key) => key !== groupField)
          .map((key) => {
            const field = metadata.fields.fields.find(
              (field) => field.key === key,
            );
            return field ? (
              <div key={key} className="flex min-w-0 items-center">
                <dt className="sr-only">{field.label}</dt>
                <dd className="min-w-0 truncate">
                  {renderCompactFieldValue(queryClient, entity, row, field)}
                </dd>
              </div>
            ) : null;
          })}
      </dl>
    </Panel>
  );
}
