import { scoredEntities } from "@cubby/schemas/data-quality";
import { isSlotListView } from "@cubby/schemas/entity-definitions/presentation-types";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { GeneratedEntitySortField } from "@cubby/schemas/entity-sort";
import type { ListGroupBy } from "@cubby/schemas/pagination";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { ComponentProps, ReactNode } from "react";
import { z } from "zod";

import {
  createEntityDisplayColumns,
  entityListHiddenColumns,
} from "~/entity/display/entity-display";
import { entities, entityLabel } from "~/entity/entities";
import type { StandardEntity } from "~/entity/entity-contracts";
import { useRememberRecordSequence } from "~/entity/entity-detail/record-sequence";
import { entityListFor } from "~/entity/entity-list";
import { identityListConfig } from "~/entity/entity-list/identity-list-config";
import { ListEvidenceSummary } from "~/entity/entity-list/list-evidence-summary";
import {
  declaredListReadProjection,
  type ListReadProjection,
} from "~/entity/entity-list/list-read-demand";
import { ListTotalSummary } from "~/entity/entity-list/list-total-summary";
import { FieldInspectorProvider } from "~/entity/fields/explanation/field-inspector-context";
import { useListFieldInspector } from "~/entity/fields/explanation/use-list-field-inspector";
import { getEntityFilters } from "~/entity/filter-manifest";
import { compileFilterCodec, sortToParam } from "~/entity/filters";
import { generatedBrowserCrudEntities } from "~/entity/generated/entity-routes.gen";
import {
  type TimelineEntity,
  timelineEntities,
} from "~/entity/generated/entity-timelines.gen";
import {
  type BaseListRow,
  type EntityListTreeConfig,
  useEntityList,
  type UseEntityListReturn,
} from "~/entity/hooks/use-entity-list";
import { useFilterOptions } from "~/entity/hooks/use-filter-options";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import {
  assertSpecialistColumnProvenance,
  type AnyEntityListOverride,
  type EntityListOverrideResult,
  type ListOverrideContext,
  type ListOverrideWorkbenchProps,
} from "~/entity/list-columns/types";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { type ListEntity, listEntities } from "~/entity/model/list-contracts";
import { viewsForEntity } from "~/entity/model/view-manifest";
import { usePageCount } from "~/entity/page/page";
import { useFindSuggestionsAction } from "~/entity/suggestions/find-suggestions-dialog";
import { adaptiveColumnPriority } from "~/entity/table/adaptive-column-priorities";
import { declaredColumnExplanation } from "~/entity/table/column-explanation";
import {
  createImageColumn,
  isImageColumnId,
} from "~/entity/table/column-helpers";
import { DataTableToolbar } from "~/entity/table/data-table-toolbar";
import { TableEmptyState } from "~/entity/table/entity-empty-states";
import { ListQueryProvider } from "~/entity/table/list-query-context";
import { ListWorkbench } from "~/entity/table/list-workbench";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCount } from "~/lib/number-format";
import { DataTablePagination } from "~/ui/data-ink/table/data-table-pagination";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { BackIcon } from "~/ui/icons/back.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Stack } from "~/ui/surfaces/stack";

import { EntityShelf } from "./entity-shelf";
import { useGroupAddRows } from "./group-add-row";
import type { GroupDrillBack } from "./group-drill-down";
import { GroupLabelsProvider } from "./group-value-label";
import {
  groupBySearchValue,
  listGroupingFor,
  PIVOT_VIEW_ID,
  pivotAvailable,
  pivotShare,
} from "./list-grouping";
import { listNested, nestSearchValue } from "./list-nesting";
export { listGroupBy } from "./list-grouping";
import { ListDisplaySections } from "./list-display-sections";
import {
  EntityListCardDensityProvider,
  useEntityListCardDensity,
  useListSearch,
} from "./list-search";
export {
  EntityListCardDensityProvider,
  useEntityListCardDensity,
  useListSearch,
};
import { toggleInSet } from "~/lib/toggle-in-set";

import type { ListSearch } from "./list-slot-types";
import { listSlotFor } from "./list-slots";
import { resolveListView } from "./resolve-list-view";
const EntityBoard = lazy(() =>
  import("./board/entity-board").then((module) => ({
    default: module.EntityBoard,
  })),
);

const EntityPivot = lazy(() =>
  import("./pivot/entity-pivot").then((module) => ({
    default: module.EntityPivot,
  })),
);

/** The `?view=` that opens the table: absent when it is the default view. */
function tableViewParam(queryClient: QueryClient, entity: BrowserRoutedEntity) {
  const views = entityMetadata(queryClient, entity).summary.list.views;
  return views[0] === "table" || !views.includes("table") ? undefined : "table";
}

const EntityTimeline = lazy(() =>
  import("~/entity/timeline/entity-timeline").then((module) => ({
    default: module.EntityTimeline,
  })),
);

/* -------------------------------------------------------------------------- */
/* Overrides                                                                   */
/* -------------------------------------------------------------------------- */

const NO_OVERRIDE: AnyEntityListOverride = { use: () => ({}) };
/** The inspected card or tile, so the inspector can jump off it. */
const currentCardBox = () =>
  document
    .querySelector(
      '[data-testid="entity-card-grid"] [aria-current="true"], [data-testid="entity-contact-sheet"] [aria-current="true"]',
    )
    ?.getBoundingClientRect() ?? null;
const ignoreStatusTarget = () => {};
const EMBEDDED_CONTEXT = { search: {}, navigate: () => {} };
/** Top-level lists inspect through the Peek → Nested Sheet → Dossier continuum. */
const DEFAULT_PREVIEW = { responsiveInspector: true, continuum: true } as const;
/**
 * A module's own preview choices (a custom inspector, a phone sheet) still
 * present through the continuum.
 */
function useListPreviewOptions(listOptions: { preview?: object } | undefined) {
  const preview = listOptions?.preview;
  return useMemo(() => ({ ...DEFAULT_PREVIEW, ...preview }), [preview]);
}
const useNoWorkbenchProps = (
  _list: UseEntityListReturn<BaseListRow>,
): ListOverrideWorkbenchProps<BaseListRow> => ({});

const isListEntity = (entity: BrowserRoutedEntity): entity is ListEntity =>
  listEntities.some((candidate) => candidate === entity);
const isTimelineEntity = (
  entity: BrowserRoutedEntity,
): entity is TimelineEntity =>
  timelineEntities.some((candidate) => candidate === entity);

const isStandardEntity = (
  entity: BrowserRoutedEntity,
): entity is StandardEntity =>
  generatedBrowserCrudEntities.some((candidate) => candidate === entity);

function useListColumns(
  entity: BrowserRoutedEntity,
  parts: EntityListOverrideResult<BaseListRow, object>,
  nested: boolean,
) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const helper = useMemo(() => createCubbyColumnHelper<BaseListRow>(), []);
  const { overrides, compose } = parts;
  // An entity with no standard update command (Run) gets no writer at all.
  const onSaveField = useEntityFieldSave(entity);
  const identity = useMemo(
    () =>
      identityListConfig(queryClient, entity, {
        generatedCrud: isStandardEntity(entity),
        flatRows: !parts.tree && !nested,
      }),
    [entity, parts.tree, nested, queryClient],
  );
  const identityEditable = useMemo(() => {
    if (!identity.canAutoEdit || parts.list?.nameEditable || !onSaveField)
      return undefined;
    return {
      // `identityListConfig` proves this is the same non-null text field in
      // the generated entity's update roster.
      onSave: (newValue: string, row: BaseListRow) =>
        onSaveField(row, identity.titleField, newValue),
    };
  }, [identity, onSaveField, parts.list?.nameEditable]);
  const columns = useMemo(() => {
    const declared = createEntityDisplayColumns(
      queryClient,
      entity,
      helper,
      overrides,
      {
        onSaveField,
      },
    );
    const composed = compose
      ? assertSpecialistColumnProvenance(entity, declared, compose(declared))
      : declared;
    // Every list leads with the image column; an entity with no image source
    // shows its icon there, so rows of every kind share one shape.
    const imageId = entityMetadata(queryClient, entity).fields.fields.some(
      (field) => field.key === "images" && field.display.list,
    )
      ? "images"
      : "image";
    const hasImageColumn = composed
      .visit((column) => isImageColumnId(column.id))
      .some(Boolean);
    if (hasImageColumn) return composed;
    return createCubbyColumnCollection<BaseListRow>((add) => {
      add(
        createImageColumn(helper, {
          entity,
          id: imageId,
          explanation: declaredColumnExplanation(queryClient, entity, imageId),
        }),
      );
      composed.visit(add);
    });
  }, [entity, helper, overrides, compose, onSaveField, queryClient]);
  return { columns, identityEditable };
}

function useListInitialColumnVisibility(
  entity: BrowserRoutedEntity,
  overrides?: Record<string, boolean>,
) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  return useMemo(
    () => ({
      ...entityListHiddenColumns(queryClient, entity),
      // Audit dates stay off the default roster; `useEntityList` brings one back
      // while it is the sort.
      createdAt: false,
      updatedAt: false,
      // Stage is operational evidence. Keep it available in Display while
      // leaving the daily comparison and the Run's own status unobstructed.
      machineryStage: false,
      ...overrides,
    }),
    [entity, overrides, queryClient],
  );
}

function useAdaptiveColumns(
  entity: BrowserRoutedEntity,
  options?: { initialColumnVisibility?: Record<string, boolean> },
) {
  const overrides = options?.initialColumnVisibility;
  return useMemo(
    () => ({
      priority: adaptiveColumnPriority(entity),
      forceVisible: Object.entries(overrides ?? {})
        .filter(([, visible]) => visible)
        .map(([id]) => id),
    }),
    [entity, overrides],
  );
}

/* -------------------------------------------------------------------------- */
/* Component                                                                   */
/* -------------------------------------------------------------------------- */

export interface GenericEntityListProps {
  entity: BrowserRoutedEntity;
  /** Test seam: replaces the entity's generic list read. */
  operations?: { list?: ListQueryOptionsFn<object, BaseListRow> };
  override?: AnyEntityListOverride;
  readProjection?: ListReadProjection;
}

const scoredEntitySet = new Set<string>(scoredEntities);
const isScoredEntity = (entity: string) => scoredEntitySet.has(entity);

/**
 * Standard columns a named-column embed shows only when it names them. A
 * scored entity's Quality column is on by default instead (unless its
 * declaration hides it): the score is the record's health at a glance.
 */
const STANDARD_OPTIONAL_COLUMNS = ["machineryStage"] as const;

/** A scoped roster uses the same columns, reads, selection and workbench as a page. */
export function EmbeddedEntityList<E extends ListEntity & BrowserRoutedEntity>({
  entity,
  filters,
  savedViewId,
  pageSize,
  columns: visibleColumns,
  initialColumnVisibility,
  sort,
  allLink = false,
  detail,
  actions,
  operations,
  refreshIntervalMs,
  readProjection,
}: {
  entity: E;
  filters?: object;
  savedViewId?: string;
  pageSize: number;
  columns?: readonly string[];
  initialColumnVisibility?: Record<string, boolean>;
  /** Checked against the entity's declared sort roster; the server rejects others. */
  sort?: { id: GeneratedEntitySortField<E>; desc: boolean }[];
  allLink?: boolean;
  detail?: {
    label: string;
    render: (row: BaseListRow) => ReactNode;
  };
  actions?: (list: UseEntityListReturn<BaseListRow>) => ReactNode;
  operations?: GenericEntityListProps["operations"];
  refreshIntervalMs?: number;
  readProjection?: ListReadProjection;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const view = useMemo(
    () =>
      viewsForEntity(queryClient, entity).find(
        (candidate) => candidate.id === savedViewId,
      ),
    [queryClient, entity, savedViewId],
  );
  if (savedViewId && !view)
    throw new Error(`Unknown saved view: ${entity}.${savedViewId}`);
  const parts = NO_OVERRIDE.use(EMBEDDED_CONTEXT);
  const { columns: declared } = useListColumns(entity, parts, false);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const helper = useMemo(() => createCubbyColumnHelper<BaseListRow>(), []);
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<BaseListRow>((add) => {
        if (detail)
          add(
            helper.display({
              id: "disclosure",
              header: "",
              size: 32,
              minSize: 32,
              maxSize: 32,
              meta: { provenance: null },
              cell: ({ row }) => (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`${detail.label} ${row.original.id}`}
                  aria-expanded={openIds.has(row.id)}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenIds((previous) => toggleInSet(previous, row.id));
                  }}
                >
                  {openIds.has(row.id) ? (
                    <ChevronDownIcon aria-hidden />
                  ) : (
                    <ChevronRightIcon aria-hidden />
                  )}
                </Button>
              ),
            }),
          );
        declared
          .filter(
            (column) =>
              !visibleColumns ||
              visibleColumns.includes(String(column.id)) ||
              isImageColumnId(column.id),
          )
          .visit(add);
      }),
    [declared, detail, helper, openIds, visibleColumns],
  );
  const qualityByDefault =
    isScoredEntity(entity) &&
    !entityMetadata(queryClient, entity).fields.fields.some(
      (field) =>
        (field.display.columnId ?? field.key) === "dataQuality" &&
        field.display.listHidden,
    );
  // Named columns also govern the standard stage and quality columns, which
  // the list adds after the entity's own; image and identity always show.
  const namedColumnVisibility = useMemo(
    () =>
      visibleColumns
        ? {
            ...Object.fromEntries(
              STANDARD_OPTIONAL_COLUMNS.map((id) => [
                id,
                visibleColumns.includes(id),
              ]),
            ),
            dataQuality:
              visibleColumns.includes("dataQuality") || qualityByDefault,
            ...(readProjection
              ? Object.fromEntries(
                  declared.visit(({ id }) => [
                    id,
                    visibleColumns.includes(String(id)) || isImageColumnId(id),
                  ]),
                )
              : {}),
            ...initialColumnVisibility,
          }
        : initialColumnVisibility,
    [
      visibleColumns,
      initialColumnVisibility,
      readProjection,
      declared,
      qualityByDefault,
    ],
  );
  const tableStateOptions = useMemo(
    () => ({
      readUrlState: false,
      urlSync: false,
      syncPaginationToUrl: false,
      initialPagination: { pageIndex: 0, pageSize },
      initialFilter: view?.filters,
      initialSorting: sort ?? view?.sort,
      initialSort: (sort ?? view?.sort)?.[0]?.id,
      initialSortDesc: (sort ?? view?.sort)?.[0]?.desc,
    }),
    [pageSize, sort, view],
  );
  const list = useEntityList<BaseListRow, object>({
    entity,
    queryOptions: operations?.list ?? entityListFor(entity).listQueryPlan,
    selectedQueryOptions:
      readProjection && !operations?.list
        ? entityListFor(entity).selectedListQueryPlan
        : undefined,
    readProjection,
    columns,
    scopeFilters: filters,
    initialColumnVisibility: namedColumnVisibility,
    tableStateOptions,
    preview: {},
    selectable: Boolean(actions),
  });
  const { closePreview, onRowClick } = list.inspection;
  const fieldInspector = useListFieldInspector({
    rows: () => list.workbench.table.getRowModel().rows,
    onOpen: closePreview,
    steps: true,
  });
  const codec = compileFilterCodec(getEntityFilters(queryClient, entity));
  const refresh = list.workbench.refreshControls.onRefresh;
  useEffect(() => {
    if (!refreshIntervalMs) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, refreshIntervalMs);
    return () => clearInterval(timer);
  }, [refresh, refreshIntervalMs]);
  const currentFilters = z
    .record(z.string(), z.json().optional())
    .parse(list.currentFilters);
  const search = codec.encode((key) => {
    const value =
      currentFilters[key] ??
      list.workbench.table.state.columnFilters.find(
        (filter) => filter.id === key,
      )?.value;
    return Array.isArray(value) &&
      value.every((entry) => typeof entry === "string")
      ? value
      : typeof value === "string"
        ? value
        : typeof value === "boolean"
          ? String(value)
          : undefined;
  });
  return (
    <FieldInspectorProvider value={fieldInspector.host}>
      <Stack gap="sm">
        {actions?.(list)}
        <ListWorkbench
          model={{ ...list.workbench, infiniteScroll: undefined }}
          mode="embedded"
          ariaLabel={`${entities[entity].pluralLabel} table`}
          rowDetail={
            detail
              ? { openIds, render: (row) => detail.render(row.original) }
              : undefined
          }
          onRowClick={(row) => {
            if (!fieldInspector.retarget(row)) onRowClick(row);
          }}
          {...fieldInspector.over({ title: "", onClose: closePreview })}
          emptyState={
            <TableEmptyState entity={entity} table={list.workbench.table} />
          }
        />
        {allLink && list.totalCount !== undefined ? (
          <Link
            to={`/${entities[entity].basePath}`}
            search={{
              ...search,
              sort: sortToParam(list.workbench.table.state.sorting),
            }}
            className="text-xs text-link hover:underline"
          >
            All {formatCount(list.totalCount)}
          </Link>
        ) : null}
        <list.inspection.PreviewSheet />
      </Stack>
    </FieldInspectorProvider>
  );
}

/**
 * The one list page: rendered from `entityMetadata(queryClient, entity).summary.list` over
 * `useEntityList` + `ListWorkbench`, with the entity's hand-written half
 * (`entities/list-columns/<entity>`) and slot views (`listSlots`) plugged
 * in by its route component. The view switcher and header live in `listPage`.
 */
export function GenericEntityList({
  entity,
  operations,
  override = NO_OVERRIDE,
  readProjection,
}: GenericEntityListProps) {
  const { search, navigate } = useListSearch();
  const queryClient = useQueryClient();
  const { view, requestedView } = resolveListView(queryClient, entity, search);
  const { density } = useEntityListCardDensity();
  const isMobile = useIsMobile();
  // Pivot is desktop and tablet only; a phone keeps the grouped list.
  const pivot =
    requestedView === PIVOT_VIEW_ID &&
    !isMobile &&
    isListEntity(entity) &&
    pivotAvailable(entityMetadata(queryClient, entity).listFields.grouping);

  const body = (bodyView: ComponentProps<typeof ServerListBody>["view"]) => (
    <ServerListBody
      entity={entity}
      view={bodyView}
      override={override}
      readProjection={readProjection ?? declaredListReadProjection}
      context={{ search, navigate }}
      operations={operations}
    />
  );
  if (density === "contact-sheet") return body("contact-sheet");
  if (pivot) return body(PIVOT_VIEW_ID);
  if (typeof view === "object" && view.kind === "board") {
    if (!isListEntity(entity))
      throw new Error(`${entity} has no board list read`);
    return (
      <Suspense fallback={<Skeleton className="h-[400px] w-full" />}>
        <EntityBoard
          entity={entity}
          view={view}
          search={search}
          navigate={navigate}
        />
      </Suspense>
    );
  }
  if (isSlotListView(view)) {
    const Slot = listSlotFor(entity, view.id);
    return Slot ? (
      <Suspense fallback={<Skeleton className="h-[400px] w-full" />}>
        {/* oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry */}
        <Slot search={search} navigate={navigate} />
      </Suspense>
    ) : null;
  }
  return body(view);
}

function ServerListBody({
  entity,
  view,
  override,
  readProjection,
  context,
  operations,
}: {
  entity: BrowserRoutedEntity;
  view: "table" | "shelf" | "contact-sheet" | "timeline" | typeof PIVOT_VIEW_ID;
  override: AnyEntityListOverride;
  readProjection?: ListReadProjection;
  context: ListOverrideContext;
  operations: GenericEntityListProps["operations"];
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const { density } = useEntityListCardDensity();
  const parts = override.use(context);
  // A module's hand-written tree (heterogeneous rows)
  // wins; otherwise the table nests under the declared `list.tree`, read
  // from the server root by root. Cards and the timeline stay flat.
  const nested =
    !parts.tree &&
    view === "table" &&
    listNested(queryClient, entity, context.search);
  const { navigate } = context;
  const nestToggle = useMemo(
    () =>
      readProjection?.nesting === "flat" ||
      parts.tree ||
      !entityMetadata(queryClient, entity).summary.list.tree?.toggle
        ? undefined
        : {
            nested: listNested(queryClient, entity, context.search),
            onNestedChange: (value: boolean) =>
              navigate(
                { nest: nestSearchValue(queryClient, entity, value) },
                { replace: true },
              ),
          },
    [entity, navigate, queryClient, context.search, readProjection, parts.tree],
  );
  // Absent rather than empty, so SSR and the client share one query key.
  const grouping = listGroupingFor(queryClient, entity, context.search);
  const groupBy = grouping.length > 0 ? [...grouping] : undefined;
  const onGroupByChange = useCallback(
    (key: string | null) =>
      navigate({
        groupBy: groupBySearchValue(queryClient, entity, key ? [{ key }] : []),
      }),
    [entity, navigate, queryClient],
  );
  // A hierarchy drill pushes history, so the browser's Back also returns.
  const onGroupByDrill = useCallback(
    (next: readonly ListGroupBy[]) =>
      navigate({ groupBy: groupBySearchValue(queryClient, entity, next) }),
    [entity, navigate, queryClient],
  );
  const filterOptions = useFilterOptions({ ...parts.list?.filterOptions });
  // Cards and Compact keep the same query, filtering, ordering, and page as
  // List. A search changes the roster, never the chosen presentation.
  const renderedView = view;
  const { columns, identityEditable } = useListColumns(entity, parts, nested);
  const listOptions = useMemo(() => {
    if (parts.list?.nameEditable || !identityEditable) return parts.list;
    return { ...parts.list, nameEditable: identityEditable };
  }, [identityEditable, parts.list]);
  const previewOptions = useListPreviewOptions(listOptions);
  const listOperation = operations?.list;
  const queryOptions = useMemo((): ListQueryOptionsFn<object, BaseListRow> => {
    if (listOperation) return listOperation;
    if (!isListEntity(entity)) throw new Error(`${entity} has no list read`);
    return entityListFor(entity).listQueryPlan;
  }, [entity, listOperation]);

  const selectedQueryOptions = useMemo(():
    | ListQueryOptionsFn<object, BaseListRow>
    | undefined => {
    if (listOperation || !readProjection || !isListEntity(entity))
      return undefined;
    return entityListFor(entity).selectedListQueryPlan;
  }, [entity, listOperation, readProjection]);

  // `deletable` defaults ON: a top-level list page owns its entity's rows,
  // where an embedded relationship ledger does not.
  const initialColumnVisibility = useListInitialColumnVisibility(
    entity,
    listOptions?.initialColumnVisibility,
  );
  const adaptiveColumns = useAdaptiveColumns(entity, listOptions);
  const list = useEntityList<BaseListRow, object, BaseListRow>({
    entity,
    queryOptions,
    selectedQueryOptions,
    readProjection,
    columns,
    deletable: true,
    ...listOptions,
    preview: previewOptions,
    initialColumnVisibility,
    adaptiveColumns,
    filterOptions,
    // SAFETY: the flat and tree overloads only differ in whether `tree` is
    // present; the hook branches on it at runtime.
    tree: parts.tree as EntityListTreeConfig<BaseListRow, BaseListRow>,
    serverTree: nested,
    foldGroups: view === "table" && readProjection?.foldGroups === true,
    nestToggle,
    // Timeline is already arranged by date, so it reads the list flat.
    groupBy: view === "timeline" ? undefined : groupBy,
    onGroupByChange: view === "timeline" ? undefined : onGroupByChange,
    // Timeline reads ungrouped, so it never drills.
    onGroupByDrill,
    summaryOnly: view === PIVOT_VIEW_ID,
  });
  usePageCount(list.totalCount);
  useRememberRecordSequence(entity, list.data, list.totalCount);
  const [chipsTarget, setChipsTarget] = useState<HTMLDivElement | null>(null);
  const groupAdd = useGroupAddRows({
    entity,
    grouping: entityMetadata(queryClient, entity).listFields.grouping,
    groupBy: list.groupSummary?.groupBy,
  });
  const workbench = useMemo(() => {
    const groupConfig = list.workbench.groupConfig;
    if (!groupAdd.addRow || !groupConfig) return list.workbench;
    return {
      ...list.workbench,
      groupConfig: { ...groupConfig, addRow: groupAdd.addRow },
    };
  }, [groupAdd.addRow, list.workbench]);
  // The module's hook or a no-op: one call per render either way.
  const useWorkbenchProps = parts.useWorkbench ?? useNoWorkbenchProps;
  const workbenchProps = useWorkbenchProps(list);
  const {
    onRowClick,
    onRowOpen,
    onRowHover,
    onRowHoverEnd,
    inspectRow,
    PreviewSheet,
    preview,
    floatingInspector,
    closePreview,
    rowOverlay,
    inspectorToggle,
  } = list.inspection;
  const fieldInspector = useListFieldInspector({
    rows: () =>
      renderedView === "table"
        ? list.workbench.table.getRowModel().rows
        : list.data.map((original) => ({ id: original.id, original })),
    onOpen: closePreview,
    steps: renderedView === "table",
  });
  const { currentRowId, inspector } = fieldInspector.over({
    title: preview
      ? (preview.name ?? `${entityLabel(preview.entityKind)} ${preview.id}`)
      : `${entities[entity].label} inspector`,
    onClose: closePreview,
    content: floatingInspector,
    currentRowId: preview?.rowKey ?? preview?.id,
  });
  const { content: inspectorPanel, ...cardInspector } = inspector;
  // Bulk actions only exist in List. Do not leave a hidden selection behind
  // when Cards or Compact becomes the active presentation.
  useEffect(() => {
    if (
      renderedView !== "table" &&
      Object.keys(list.workbench.table.atoms.rowSelection?.get() ?? {}).length >
        0
    )
      list.workbench.table.resetRowSelection();
  }, [list.workbench.table, renderedView]);
  const sweepEntity = z.enum(shortcodeEntities).safeParse(entity);
  const sweep = useFindSuggestionsAction({
    entity: sweepEntity.success ? sweepEntity.data : null,
    filters: list.currentFilters,
  });
  const { contextualStatus } = workbenchProps;
  const isMobile = useIsMobile();
  const [statusTarget, setStatusTarget] = useState<HTMLDivElement | null>(null);
  const hydrated = useHydrated();
  const footerContent = (
    setTarget: (element: HTMLDivElement | null) => void,
  ) => (
    <ListFooterContent
      list={list}
      totals={entityMetadata(queryClient, entity).summary.list.totals.map(
        (total) => ({
          ...total,
          metricKey:
            total.keys.length === 1
              ? entityMetadata(
                  queryClient,
                  entity,
                ).summary.list.evidenceMetrics.find(
                  (metric) => metric.key === total.keys[0],
                )?.key
              : undefined,
        }),
      )}
      evidenceMetrics={
        entityMetadata(queryClient, entity).summary.list.evidenceMetrics
      }
      contextualStatus={contextualStatus}
      setStatusTarget={setTarget}
      totalsOverride={parts.footerTotals?.(list)}
    />
  );
  // Until hydration `useIsMobile` reads false, so a phone's cards and the
  // desktop pane both render and CSS shows one; the phone's line renders then
  // too, or it lands above the cards later and moves them. Only the copy that
  // stays mounted owns the status target.
  const footerRow = (phone: boolean) => (
    <div
      data-list-footer=""
      className={cn(
        "sticky bottom-0 z-10 flex min-h-(--table-row-height) flex-wrap items-center gap-x-3 border-t border-border bg-well px-2 text-xs text-muted-foreground tabular-nums md:px-4",
        phone && !hydrated && "md:hidden",
      )}
    >
      {footerContent(phone && !isMobile ? ignoreStatusTarget : setStatusTarget)}
    </div>
  );

  const body = (
    <>
      {parts.above?.(list)}
      {/* A hosted list reports itself ready once its first read settles. */}
      <div
        className="min-w-0"
        data-list-loading={list.workbench.isLoading ? "" : undefined}
      >
        {/* Active-filter chips, portaled in by the table's query tools; the row
            collapses when no filter is active. */}
        <div
          ref={setChipsTarget}
          data-workbench-filters=""
          className="flex min-w-0 border-b border-border px-2 py-1 empty:hidden md:px-4"
        />
        <GroupDrillBackBar back={list.drillBack} />
        {/* A phone has no pane footer: the same line sits above its cards. */}
        {(isMobile || !hydrated) && renderedView === "table"
          ? footerRow(true)
          : null}
        <Stack gap="sm">
          {renderedView !== "table" && (
            <DataTableToolbar
              table={list.workbench.table}
              entity={entity}
              portalWorkbenchUtilities
              additionalContent={
                renderedView === "shelf" || renderedView === "contact-sheet"
                  ? inspectorToggle
                  : undefined
              }
            />
          )}
          {renderedView === "table" && (
            <FieldInspectorProvider value={fieldInspector.host}>
              <ListWorkbench
                model={workbench}
                ariaLabel={`${entities[entity].pluralLabel} table`}
                onRowClick={(row) => {
                  if (!fieldInspector.retarget(row)) onRowClick(row);
                }}
                onRowOpen={onRowOpen}
                onRowHover={onRowHover}
                onRowHoverEnd={onRowHoverEnd}
                currentRowId={currentRowId}
                inspector={inspector}
                rowOverlay={rowOverlay}
                inspectorToggle={inspectorToggle}
                {...workbenchProps}
                contextualStatus={null}
                footerContent={
                  isMobile ? undefined : footerContent(setStatusTarget)
                }
              />
            </FieldInspectorProvider>
          )}
          {(renderedView === "shelf" || renderedView === "contact-sheet") && (
            <FieldInspectorProvider value={fieldInspector.host}>
              <FloatingInspectorLayout
                selection={currentCardBox}
                {...cardInspector}
                panel={inspectorPanel}
                className="pe-(--floating-inspector-inset)"
              >
                <div className="min-w-0">
                  <EntityShelf
                    emptyState={
                      <TableEmptyState
                        entity={entity}
                        table={list.workbench.table}
                      />
                    }
                    entity={entity}
                    // `data` is the canonical flat server projection before
                    // tree nesting and synthetic grouping rows reach the table.
                    // A shelf must never turn either into cards.
                    items={list.data}
                    isLoading={list.workbench.isLoading}
                    error={list.workbench.error}
                    infiniteScroll={list.workbench.infiniteScroll}
                    compact={density === "compact"}
                    contactSheet={renderedView === "contact-sheet"}
                    groupConfig={list.workbench.groupConfig}
                    onRetry={() =>
                      void list.workbench.refreshControls.onRefresh()
                    }
                    onInspect={(record) => {
                      const row = { id: record.id, original: record };
                      if (!fieldInspector.retarget(row)) inspectRow(row);
                    }}
                    onRowHover={(record) =>
                      onRowHover({
                        id: record.id,
                        original: record,
                      })
                    }
                    onRowHoverEnd={(record) =>
                      onRowHoverEnd({ id: record.id, original: record })
                    }
                    currentRowId={currentRowId}
                  />
                </div>
              </FloatingInspectorLayout>
            </FieldInspectorProvider>
          )}
          {(renderedView === "shelf" || renderedView === "contact-sheet") &&
            !list.workbench.infiniteScroll && (
              <DataTablePagination
                table={list.workbench.table}
                timing={list.workbench.timing}
              />
            )}
          {renderedView === PIVOT_VIEW_ID && (
            <Suspense fallback={<Skeleton className="h-[400px] w-full" />}>
              <EntityPivot
                metricDefinitions={[
                  ...entityMetadata(queryClient, entity)
                    .listFields.metrics.filter(
                      (metric) =>
                        !entityMetadata(
                          queryClient,
                          entity,
                        ).summary.list.evidenceMetrics.some(
                          ({ key }) => key === metric.key,
                        ),
                    )
                    .map((metric) => ({
                      ...metric,
                      description:
                        Object.entries(
                          entityMetadata(queryClient, entity).listFields
                            .presentation,
                        ).find(([key]) => key === metric.key)?.[1]
                          .description ??
                        "Each matching record contributes its whole value once per total.",
                    })),
                  ...entityMetadata(queryClient, entity).summary.list
                    .evidenceMetrics,
                ]}
                labels={listGroupingFor(
                  queryClient,
                  entity,
                  context.search,
                ).map(
                  (dimension) =>
                    entityMetadata(
                      queryClient,
                      entity,
                    ).listFields.grouping.find(
                      (choice) => choice.key === dimension.key,
                    )?.label ?? dimension.key,
                )}
                icons={listGroupingFor(queryClient, entity, context.search).map(
                  (dimension) =>
                    entityMetadata(
                      queryClient,
                      entity,
                    ).listFields.grouping.find(
                      (choice) => choice.key === dimension.key,
                    )?.icon ?? "kind",
                )}
                recordLabel={{
                  one: entities[entity].label.toLowerCase(),
                  other: entities[entity].pluralLabel.toLowerCase(),
                }}
                summary={list.groupSummary}
                isLoading={list.workbench.isLoading}
                isTransitioning={
                  list.workbench.infiniteScroll?.isTransitioning ?? false
                }
                error={list.workbench.error}
                onRetry={() => void list.workbench.refreshControls.onRefresh()}
                share={pivotShare(context.search)}
                onShareChange={(share) =>
                  navigate(
                    { share: share === "row" ? undefined : share },
                    { replace: true },
                  )
                }
                onDrill={(path) => {
                  list.groupSummary?.drill(path);
                  navigate({ view: tableViewParam(queryClient, entity) });
                }}
              />
            </Suspense>
          )}
          {renderedView === "timeline" && isTimelineEntity(entity) && (
            <ListTimeline
              entity={entity}
              filters={list.currentFilters}
              context={context}
            />
          )}
          {renderedView !== "table" ? footerRow(false) : null}
        </Stack>
      </div>
      {sweep.dialog}
      {groupAdd.dialog}
      <PreviewSheet />
      {renderedView !== "table" ? (
        <>
          {rowOverlay}
          {list.workbench.deleteDialog}
        </>
      ) : null}
      {parts.below?.(list)}
    </>
  );
  const listQuery = isListEntity(entity)
    ? {
        entity,
        filters: list.currentFilters,
        matching: list.totalCount,
        chipsTarget,
        statusTarget,
        declaresTotals:
          Boolean(parts.footerTotals) ||
          entityMetadata(queryClient, entity).summary.list.totals.length > 0,
        displaySections: <ListDisplaySections entity={entity} />,
        actionsMenuItems: sweep.menuItem,
      }
    : null;
  const provided = listQuery ? (
    <ListQueryProvider value={listQuery}>{body}</ListQueryProvider>
  ) : (
    body
  );
  const wrapData = useMemo(
    () =>
      list.foldedMemberRows.length > 0
        ? [...list.data, ...list.foldedMemberRows]
        : list.data,
    [list.data, list.foldedMemberRows],
  );
  return (
    <GroupLabelsProvider
      grouping={entityMetadata(queryClient, entity).listFields.grouping}
      groupBy={list.groupSummary?.groupBy}
      groups={list.groupSummary?.groups ?? []}
    >
      {parts.wrap
        ? parts.wrap(provided, {
            data: wrapData,
          })
        : provided}
    </GroupLabelsProvider>
  );
}

/**
 * What a list adds to the footer line: its declared totals, its unresolved
 * membership, and domain and suggestion status. Membership follows the server: a
 * counted page reports a number only under a result filter, so an absent count
 * means no record here is unresolved and nothing is said.
 */
/** Back out of the latest hierarchy drill, restoring its grouping and filter. */
function GroupDrillBackBar({ back }: { back: GroupDrillBack | undefined }) {
  if (!back) return null;
  return (
    <div className="flex min-w-0 items-center border-b border-border px-2 py-1 md:px-4">
      <Button
        variant="ghost"
        size="sm"
        onClick={back.onBack}
        aria-label={`Back from ${back.label}`}
      >
        <BackIcon aria-hidden className="size-3.5" />
        <span className="truncate">Back from {back.label}</span>
      </Button>
    </div>
  );
}

function ListFooterContent({
  list,
  totals,
  contextualStatus,
  setStatusTarget,
  totalsOverride,
  evidenceMetrics,
}: {
  list: UseEntityListReturn<BaseListRow>;
  totals: Parameters<typeof ListTotalSummary>[0]["totals"];
  contextualStatus: ReactNode;
  setStatusTarget: (element: HTMLDivElement | null) => void;
  totalsOverride?: ReactNode;
  evidenceMetrics: Parameters<typeof ListEvidenceSummary>[0]["definitions"];
}) {
  const showingUnresolved = list.resultMembership === "unresolved";
  const unresolved = list.unresolvedCount ?? 0;
  const pending =
    list.workbench.infiniteScroll.isTransitioning || list.workbench.isLoading;
  return (
    <>
      <div
        data-table-pending={pending ? "" : undefined}
        className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
      >
        {totalsOverride ?? (
          <ListTotalSummary
            totals={totals}
            metrics={list.metrics}
            labels={list.totalLabels}
            failed={list.workbench.error !== null && !list.totalLabels}
            scopeLabel={
              showingUnresolved
                ? "Pending records"
                : unresolved > 0
                  ? "Matched records"
                  : undefined
            }
          />
        )}
        <ListEvidenceSummary
          definitions={evidenceMetrics}
          metrics={list.metrics}
          failed={list.workbench.error !== null}
        />
      </div>
      {(showingUnresolved || unresolved > 0) && (
        // The honest footnote: only the server's own unresolved count, never
        // an invented archived or merged tally.
        <div
          data-list-footnote=""
          className="flex shrink-0 items-center gap-1.5 border-l border-border pl-3"
        >
          <output
            className={
              showingUnresolved ? undefined : "font-medium text-warning-ink"
            }
          >
            {showingUnresolved
              ? "Showing pending"
              : `${formatCount(unresolved)} pending`}
          </output>
          <Button
            variant="link"
            size="xs"
            onClick={() =>
              list.setResultMembership(
                showingUnresolved ? "known" : "unresolved",
              )
            }
          >
            {showingUnresolved ? "Show matched" : "Show pending"}
          </Button>
        </div>
      )}
      {contextualStatus}
      <div
        ref={setStatusTarget}
        data-workbench-status=""
        className="min-w-0 empty:hidden"
      />
    </>
  );
}

/** The Timeline view: the entity's timeline over the current filters, window in the search keys. */
function ListTimeline({
  entity,
  filters,
  context,
}: {
  entity: TimelineEntity;
  filters: object;
  context: ListOverrideContext;
}) {
  const { search, navigate } = context;
  const controls = z
    .object({
      timelineFrom: z.string().optional(),
      timelineTo: z.string().optional(),
      timelineOrder: z.enum(["asc", "desc"]).optional(),
      timelineMode: z.enum(["events", "lifecycles"]).optional(),
    })
    .catch({})
    .parse(search);
  return (
    <Suspense fallback={<Skeleton className="h-[400px] w-full" />}>
      <EntityTimeline
        entity={entity}
        filters={filters}
        from={controls.timelineFrom}
        to={controls.timelineTo}
        order={controls.timelineOrder ?? "desc"}
        mode={controls.timelineMode ?? "events"}
        controlsPlacement="band"
        onControlsChange={(patch) => {
          const next: ListSearch = {};
          if ("from" in patch) next.timelineFrom = patch.from;
          if ("to" in patch) next.timelineTo = patch.to;
          if ("order" in patch) next.timelineOrder = patch.order;
          if ("mode" in patch) next.timelineMode = patch.mode;
          navigate(next, { replace: true });
        }}
      />
    </Suspense>
  );
}
