import type { Entity } from "@cubby/schemas/entity";
import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
  sectionExclusion,
  summarizeListState,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { GeneratedGroupChoice } from "@cubby/schemas/entity-list-fields";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type {
  ListBatch,
  ListGroupBy,
  ListGroupMembership,
  ListGroupSummary,
  ListGroupMetric,
  ListNesting,
  ListResultMembership,
} from "@cubby/schemas/pagination";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import type { ColumnVisibilityState } from "@tanstack/react-table";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";

import type { UnitMappingsCellValue } from "~/domains/units/ui/unit-mappings-column";
import { browserEntityDefinition, entities } from "~/entity/entities";
import {
  drilledGroupBy,
  type GroupDrillBack,
  type GroupDrillContext,
  type GroupDrillStep,
  groupDrillStep,
  type GroupSummaryModel,
  groupPathFilters,
  groupRootField,
  withGroupFilters,
  withoutGroupDrill,
} from "~/entity/entity-list/group-drill-down";
import { GroupValueLabel } from "~/entity/entity-list/group-value-label";
import {
  ListEvidenceSummary,
  ListMetricValue,
} from "~/entity/entity-list/list-evidence-summary";
import { exactGroupedColumnIds } from "~/entity/entity-list/list-grouping";
import {
  listRootsScope,
  listTreeBatches,
} from "~/entity/entity-list/list-nesting";
import {
  listReadNeedsCount,
  listReadVisibility,
  type ListReadProjection,
} from "~/entity/entity-list/list-read-demand";
import {
  getEntityFilters,
  manifestFilterFields,
  menuOnlyFilterSpecs,
} from "~/entity/filter-manifest";
import { loadSelectionRecords } from "~/entity/hooks/selection-records";
import { useDeferredReferenceFilterOptions } from "~/entity/hooks/use-deferred-reference-filter-options";
import { useInfiniteTableList } from "~/entity/hooks/use-infinite-table-list";
import {
  foldedGroupRowKey,
  type LoadedFoldedMembers,
  rowGroupFoldOf,
  serverTreeRowCanExpand,
  type ServerTreeRow,
  serverTreeBatchId,
  serverTreeBatchOf,
  serverTreeStatusOf,
  useServerTreeChildren,
} from "~/entity/hooks/use-server-tree-children";
import {
  useEntityMetadata,
  listFieldPresentation,
  listGroupingMenuKey,
} from "~/entity/metadata";
import { listEntities } from "~/entity/model/list-contracts";
import type { ListPresentation } from "~/entity/model/read-presentation";
import {
  activeSavedViewFor,
  viewsForEntity,
} from "~/entity/model/view-manifest";
import { useProblemContinuation } from "~/entity/problems/problem-continuation";
import { useBatchCommands } from "~/entity/table/batch-command";
import type { RowLinkResolver } from "~/entity/table/column-helpers";
import type { ServerListWorkbenchModel } from "~/entity/table/list-workbench";
import { problemWorklistState } from "~/entity/table/problem-worklist";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import {
  overlayTableStateOptions,
  type TableStateOptions,
  type TableStateReturn,
} from "~/entity/table/use-table-state";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import { useDocumentTitle } from "~/lib/hooks/use-document-title";
import { formatCount } from "~/lib/number-format";
import { toggleInSet } from "~/lib/toggle-in-set";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  bulkActionPreview,
  type BulkActionsConfig,
} from "~/ui/data-ink/table/bulk-actions.types";
import { reconcileRowSelection } from "~/ui/data-ink/table/row-selection";
import { SectionPhaseMark } from "~/ui/data-ink/table/section-header";
import {
  constructCubbyRow,
  type CubbyColumnCollection,
  type CubbyRow,
} from "~/ui/data-ink/table/table-features";
import type { GroupConfig } from "~/ui/data-ink/table/use-grouped-list";
import { useTableConfig } from "~/ui/data-ink/table/use-table-config";
import type { RuntimeFilterOptions } from "~/ui/forms/filter-option-types";
import { showErrorToast } from "~/ui/primitives/error-details";
import { NoneValue } from "~/ui/primitives/none-value";

import { type EntityActionSubject } from "../actions/entity-actions";
import {
  type ContractDeletableOption,
  useContractDeletable,
} from "./use-deletable-config";
import {
  useEntityListPresentation,
  useEntityListActions,
  useEntityListTableState,
  listPagePlan,
  useNegotiatedListColumns,
  useEntityListColumnVisibility,
} from "./use-entity-list-presentation";
import {
  useEntityPreview,
  type UseEntityPreviewOptions,
} from "./use-entity-preview";
import { ListBulkActionBar } from "./use-list-bulk-actions";
import type { FilterInput } from "./use-standard-columns";

export interface BaseListRow {
  id: string;
  name?: string | null;
  createdAt?: string | Date;
  updatedAt?: string | Date;
  images?: Array<{ id: string; url: string; filename: string }>;
}

interface EntityListPreviewOptions extends UseEntityPreviewOptions {
  /** Override the list entity, or use each row's entityKind when null. */
  entity?: Entity | null;
}

function fixedPreviewEntity(
  listEntity: Entity,
  options: EntityListPreviewOptions | undefined,
): Entity | undefined {
  if (!options || options.entity === null) return undefined;
  return options.entity ?? listEntity;
}

// Router search also carries typed dialog and pagination state, not just filters.
const routeSearchSchema = z.record(z.string(), z.json().optional());
const ROOTS_SCOPE: ListNesting = { scope: "roots" };
/**
 * Phase sections carry their role mark; the finished section names its
 * window and reaches older records while the phase filter leaves them out.
 */
function phaseSections(
  state: { field: string; recentDays?: number } | null,
  groupBy: readonly ListGroupBy[] | undefined,
  columnFilters: readonly { id: string; value: unknown }[],
) {
  const phaseFilter = columnFilters.find(({ id }) => id === "phase")?.value;
  return {
    phaseGrouped: state !== null && groupBy?.[0]?.key === "phase",
    recentDays: state?.recentDays,
    hidesOlder: Array.isArray(phaseFilter) && !phaseFilter.includes("older"),
  };
}

/**
 * A first roots page lists its batch rows; a grouped list files each by its
 * most urgent member phase, or by its batch value under that grouping.
 */
function useBatchMemberships(
  loaded: readonly ListGroupMembership[] | undefined,
  groupBy: readonly ListGroupBy[] | undefined,
  rootBatches: readonly ListBatch[] | undefined,
  batchBy: string | undefined,
): readonly ListGroupMembership[] {
  return useMemo(() => {
    const dimension = groupBy?.length === 1 ? groupBy[0] : undefined;
    if (!dimension || !rootBatches?.length) return loaded ?? [];
    return [
      ...(loaded ?? []),
      ...rootBatches.flatMap((batch) => {
        const value =
          dimension.key === "phase"
            ? BATCH_PHASE_ORDER.find((phase) => (batch.phases[phase] ?? 0) > 0)
            : dimension.key === batchBy
              ? batch.value
              : undefined;
        return value ? [{ id: serverTreeBatchId(batch), path: [value] }] : [];
      }),
    ];
  }, [batchBy, groupBy, loaded, rootBatches]);
}

/** A batch files under its most urgent member phase. */
const BATCH_PHASE_ORDER = ["needs", "active", "finished", "older"] as const;
const isServerTreeRecord = (row: { id: string }) =>
  !serverTreeStatusOf(row) && !serverTreeBatchOf(row);
const serverTreeRowOffersExpansion = (row: { original: unknown }) =>
  serverTreeRowCanExpand(row.original);
// SAFETY: a server tree's table rows are exactly `attach`'s output.
const serverTreeSubRows = <T,>(row: T): T[] | undefined =>
  (row as ServerTreeRow<T>).subRows;

/**
 * Server-backed tree presentation. Filtering and pagination remain manual, so
 * `filterFromLeafRows` and `paginateExpandedRows` would be inert here.
 */
export interface EntityListTreeConfig<TData, TRow> {
  /**
   * Maps flat server rows to table rows and must be referentially stable. The
   * two row types differ when foreign-entity children are nested under a row.
   */
  nest: (
    rows: TRow[],
    foldedMembers?: ReadonlyMap<string, LoadedFoldedMembers<TRow>>,
  ) => TData[];
  getSubRows: (row: TData) => TData[] | undefined;
  getRowCanExpand?: (row: { original: TData }) => boolean;
  expandable?: boolean;
  rowLink?: RowLinkResolver<TData>;
  /**
   * Whether a row is an instance of the table's own `entity`. Required when
   * child rows are a foreign entity, and false for those children.
   *
   * Every mutation this hook wires — bulk delete, the row menu's Delete —
   * targets `entity`, so a foreign child handed to one goes to the wrong
   * endpoint under an id that entity never minted. Rather than trust each
   * caller to remember that twice, one predicate turns OFF both selection and
   * the row-action menu for those rows. Their own affordances live on their
   * own detail page, one click away through `rowLink`.
   */
  rowIsEntity?: (row: TData) => boolean;
  /**
   * Unique table row key, when `id` alone is not unique across depths.
   *
   * `getRowId` below defaults to `row.id`, which is right for a flat list and
   * for a tree whose children are foreign entities. It is WRONG when the same
   * entity can appear at two depths — a kit's component is a Product that may
   * sit in several kits and also have its own top-level row, so `id` would
   * collide and those rows would share expansion, selection, and React keys.
   *
   * Supplying this keeps `id` meaning "the entity's real shortcode" — so every
   * link, mutation, and row action can go on using it — while TanStack gets a
   * distinct key. The alternative (namespacing `id` itself) silently poisons
   * every `row.id` read in the table, which is a bug the type system cannot
   * catch: a branded shortcode's *input* type is a plain string, so a
   * namespaced id assigns cleanly into every mutation.
   */
  rowKey?: (row: TData) => string;
}

export interface UseEntityListOptions<
  TData extends BaseListRow,
  TFilters extends object,
  TRow extends BaseListRow = TData,
> {
  entity: BrowserRoutedEntity;
  /** The descriptor-bound plan that supplies this table's exact row type. */
  queryOptions: ListQueryOptionsFn<TFilters, TRow>;
  /** An honest selected-row adapter; selection action reloads retain queryOptions. */
  selectedQueryOptions?: ListQueryOptionsFn<TFilters, TRow>;
  readProjection?: ListReadProjection;
  buildFilters?: (tableState: TableStateReturn) => TFilters;
  /**
   * Contextual scope imposed by the surrounding page (for example, expenses
   * belonging to the displayed purchase). Saved views and top-level presets
   * must use ordinary manifest-backed filter state instead. Merged over the
   * manifest-derived filters. MUST be referentially stable.
   */
  scopeFilters?: Partial<TFilters>;
  columns: CubbyColumnCollection<TData>;
  filters?: FilterInput[];
  /** Runtime roster options; must be referentially stable. */
  filterOptions?: RuntimeFilterOptions;
  getMappings?: (item: TRow) => UnitMappingsCellValue;
  tableStateOptions?: Partial<TableStateOptions>;
  bulkActions?: BulkActionsConfig<TData>;
  /** Presentation-only Inspect action for one checked canonical row. */
  onInspectRow?: (row: { id?: string; original: TData }) => void;
  /** Canonical preview behavior for a top-level roster. */
  preview?: EntityListPreviewOptions;
  /** False for embedded specialist tables with their own contextual actions. */
  includeCatalogActions?: boolean;
  /** False for a scoped relation grid: no checkbox column or bulk bar, row menu kept. */
  selectable?: boolean;
  /**
   * What each row is *about*, when that is a different record — an inventory
   * entry is about its product. That entity's actions then appear in the row
   * menu, so a verb registered once is reachable from every table that names
   * its subject rather than only from the subject's own list.
   */
  subject?: {
    entity: Entity;
    resolve: (row: TData) => EntityActionSubject | null;
  };
  initialColumnVisibility?: Record<string, boolean>;
  /** Column ids that lead the default order. */
  columnPriority?: readonly string[];
  /** Rows to draw of a total (undefined while unknown); null draws every loaded row. */
  overviewRowsOf?: (total: number | undefined) => number | null;
  nameClassName?: string;
  /** Inline-edit callbacks must be referentially stable. */
  nameEditable?: {
    onSave: (newValue: string, row: TData) => Promise<void>;
    getValue?: (row: TData) => string | null;
  };
  nameSuffix?: (row: TData) => ReactNode;
  namePrefix?: (row: TData) => ReactNode;
  hiddenFilterColumns?: string[];
  /**
   * The active `model.grouping` choice. A key with a reason, or none the
   * entity declares, leaves the list flat.
   */
  groupBy?: ListGroupBy[];
  groupingChoices?: readonly GeneratedGroupChoice[];
  /**
   * Lets column header menus switch `groupBy` (null ungroups). Omit to keep
   * grouping fixed by the caller.
   */
  onGroupByChange?: (key: string | null) => void;
  /**
   * Sets the whole grouping when a hierarchy section's "Filter to this"
   * drills one level deeper (or Back restores it). Omit to drill by filters
   * alone.
   */
  onGroupByDrill?: (next: readonly ListGroupBy[]) => void;
  /** Read only counts and group summaries (page size 0), for Pivot. */
  summaryOnly?: boolean;
  tree?: EntityListTreeConfig<TData, TRow>;
  /**
   * Nest under the entity's declared `list.tree` on the server: page the
   * roots and read each expanded row's children. Exclusive with `tree`.
   */
  serverTree?: boolean;
  /** Opt-in server-side folding of Product groups (web Products list only). */
  foldGroups?: boolean;
  /** The nested/flat switch a `list.tree.toggle` entity offers. */
  nestToggle?: ServerListWorkbenchModel<TData>["nestToggle"];
  /**
   * Delete affordances (row menu, bulk action, confirm dialog).
   *
   * `true` uses the entity's own contract delete — its `mutation.delete`, its
   * base invalidation fan-out, and its registry label — which is what a
   * top-level list page wants (`EntityListPage` passes it by default). Omitted
   * still means NO delete: the embedded relationship ledgers rely on that,
   * since deleting a purchase out of a vendor's ledger is not what that row's
   * menu should offer. Pass a config for an entity whose contract has no
   * delete (image) or a page that needs different copy.
   */
  deletable?: ContractDeletableOption;
}

export interface UseEntityListReturn<
  TData extends BaseListRow,
  TFilters extends object = object,
  TRow = TData,
> {
  workbench: ServerListWorkbenchModel<TData>;
  listPresentation?: ListPresentation;
  currentFilters: TFilters;
  data: TRow[];
  /** Loaded member rows from any expanded folded Product groups. */
  foldedMemberRows: TRow[];
  totalCount: number | undefined;
  /** Set while `overviewRowsOf` holds rows back; `total` is undefined until counted. */
  heldRows: { drawn: number; total: number | undefined } | null;
  unresolvedCount: number | undefined;
  resultMembership: ListResultMembership;
  setResultMembership: (membership: ListResultMembership) => void;
  sums: Record<string, number> | undefined;
  totalLabels: Record<string, string> | undefined;
  metrics: Record<string, ListGroupMetric> | undefined;
  inspection: ReturnType<typeof useEntityPreview>;
  /** Present once a grouped read lands. */
  groupSummary: GroupSummaryModel | undefined;
  /** Present after a hierarchy drill while its grouping is current. */
  drillBack: GroupDrillBack | undefined;
}

type FlatEntityListOptions<
  TData extends BaseListRow,
  TFilters extends object,
> = Omit<UseEntityListOptions<TData, TFilters, TData>, "tree"> & {
  tree?: undefined;
};

type TreeEntityListOptions<
  TData extends BaseListRow,
  TFilters extends object,
  TRow extends BaseListRow,
> = Omit<UseEntityListOptions<TData, TFilters, TRow>, "tree"> & {
  tree: EntityListTreeConfig<TData, TRow>;
};

function entityListDocumentTitle(
  queryClient: QueryClient,
  entity: BrowserRoutedEntity,
  routeSearch: z.infer<typeof routeSearchSchema>,
  syncsUrl: boolean,
) {
  if (!syncsUrl) return undefined;
  return [
    entities[entity].pluralLabel,
    summarizeListState(getEntityFilters(queryClient, entity), routeSearch),
  ]
    .filter(Boolean)
    .join(": ");
}

function worklistColumnPresentation(
  worklist: ReturnType<typeof problemWorklistState>,
) {
  if (!worklist?.exact || worklist.query.source.kind !== "entity") {
    return {};
  }
  return {
    transientColumnVisibility: worklist.query.source.columnVisibility,
    revealColumns: {
      key: worklist.query.key,
      visibility: worklist.query.source.columnVisibility ?? {},
    },
  };
}

/** One section metric: sum (with avg for 2+ rows) or avg-only for intensive fields. */
function GroupMetricValue({
  metric,
  value,
}: {
  metric: { label: string; format: string; aggregate?: "sum" | "avg" };
  value: NonNullable<ListGroupSummary["metrics"]>[string];
}) {
  const money =
    metric.format === "currency" || metric.format === "signedCurrency";
  const amount = (number: number) =>
    money ? (
      <CurrencyValue value={number} interactive={false} tone={false} />
    ) : (
      formatCount(number)
    );
  const partial = value.coverage !== null && value.coverage < 1;
  if (metric.aggregate === "avg") {
    const average =
      value.sum !== null && value.presentCount > 0
        ? value.sum / value.presentCount
        : null;
    return (
      <span
        className="inline items-center"
        title={`${metric.label}: average across ${value.presentCount} of ${value.totalCount} records`}
      >
        {average === null ? (
          <NoneValue />
        ) : (
          <span className="inline-flex items-baseline gap-1">
            <span className="font-sans text-xs font-normal text-muted-foreground">
              avg
            </span>
            {amount(average)}
          </span>
        )}
        {partial && <span className="ml-1 text-muted-foreground">partial</span>}
      </span>
    );
  }
  // The mean over records with a value; absent values are not zeros.
  const average =
    value.sum !== null && value.presentCount > 1
      ? value.sum / value.presentCount
      : null;
  return (
    <span
      className="inline items-center"
      title={`${metric.label}: ${value.presentCount} of ${value.totalCount} records have a value`}
    >
      {value.sum === null ? <NoneValue /> : amount(value.sum)}
      {average !== null && (
        <span data-metric-average="" className="ml-1 text-muted-foreground">
          avg {amount(average)}
        </span>
      )}
      {partial && <span className="ml-1 text-muted-foreground">partial</span>}
    </span>
  );
}

function buildMappingsMap<TRow extends BaseListRow>(
  data: TRow[],
  getMappings: ((item: TRow) => UnitMappingsCellValue) | undefined,
  hasUnitMappings: boolean,
) {
  if (!getMappings || !hasUnitMappings) return {};
  return Object.fromEntries(
    data.map((item) => [item.id, getMappings(item)] as const),
  );
}

function listReadColumnId(column: { id?: string }): string {
  if (column.id) return column.id;
  const accessor =
    "accessorKey" in column
      ? z.string().safeParse(column.accessorKey)
      : undefined;
  return accessor?.success ? accessor.data : "";
}

function buildTreeTableOptions<
  TData extends BaseListRow,
  TRow extends BaseListRow,
>(
  tree: EntityListTreeConfig<TData, TRow> | undefined,
  serverTree: boolean,
  foldGroups: boolean,
  treeChildren: {
    expanded: Record<string, boolean> | true;
    onExpandedChange: React.Dispatch<
      React.SetStateAction<Record<string, boolean> | true>
    >;
  },
) {
  if (tree) {
    return {
      getSubRows: tree.getSubRows,
      ...(tree.getRowCanExpand
        ? { getRowCanExpand: tree.getRowCanExpand }
        : {}),
      // Rows churn on every infinite-scroll page and on every mutation
      // refetch; TanStack's default would collapse the user's expanded rows.
      autoResetExpanded: false,
      ...(foldGroups
        ? {
            expanded: treeChildren.expanded,
            onExpandedChange: treeChildren.onExpandedChange,
          }
        : {}),
    };
  }
  if (serverTree) {
    return {
      getSubRows: serverTreeSubRows<TData>,
      // Children load after expansion, so `childCount` offers the toggle.
      getRowCanExpand: serverTreeRowOffersExpansion,
      // Children arrive after expansion and pages churn; the hook owns
      // the reset (filters or sort changed), not TanStack's data reset.
      autoResetExpanded: false,
      expanded: treeChildren.expanded,
      onExpandedChange: treeChildren.onExpandedChange,
    };
  }
  return undefined;
}

/** A grouped list shows members in their own sections, so it never folds. */
const foldsGroups = (
  foldGroups: boolean,
  groupBy: readonly ListGroupBy[] | undefined,
) => foldGroups && !groupBy?.length;

function collectAvailableRowIds<TData extends BaseListRow>(input: {
  tableData: readonly TData[];
  getRowId: (row: TData) => string;
  getSubRows?: (row: TData) => TData[] | undefined;
  rowActionsGuard?: (row: TData) => boolean;
  matchingIds?: ReadonlySet<string>;
  loadedIdsByLeader?: ReadonlyMap<string, ReadonlySet<string>>;
}): Set<string> {
  const ids = new Set<string>();
  if (input.matchingIds) {
    for (const id of input.matchingIds) ids.add(id);
  }
  if (input.loadedIdsByLeader) {
    for (const known of input.loadedIdsByLeader.values()) {
      for (const id of known) ids.add(id);
    }
  }
  const visit = (rows: readonly TData[]) => {
    for (const row of rows) {
      if (!input.rowActionsGuard || input.rowActionsGuard(row)) {
        ids.add(input.getRowId(row));
      }
      const children = input.getSubRows?.(row);
      if (children) visit(children);
    }
  };
  visit(input.tableData);
  return ids;
}

function countClosedGroupUnselected<TRow extends BaseListRow>(
  rows: readonly TRow[],
  expanded: Readonly<Record<string, boolean>>,
  loadedIdsByLeader: ReadonlyMap<string, ReadonlySet<string>>,
  rowSelection: Readonly<Record<string, boolean>>,
): number {
  let total = 0;
  for (const row of rows) {
    const fold = rowGroupFoldOf(row);
    if (!fold) continue;
    if (expanded[foldedGroupRowKey(row.id)]) continue;
    const known = loadedIdsByLeader.get(row.id);
    let selectedInGroup = 0;
    if (known) {
      for (const memberId of known) {
        if (rowSelection[memberId]) selectedInGroup += 1;
      }
    }
    total += Math.max(0, fold.count - selectedInGroup);
  }
  return total;
}

/** The loaded rows an overview draws, and what it holds back. */
function useDrawnRows<TRow>(
  loadedRows: TRow[],
  {
    pages,
    totalCount,
    isLoading,
  }: {
    pages?: readonly { meta: { hasNextPage: boolean } }[];
    totalCount: number | undefined;
    isLoading: boolean;
  },
  overviewRowsOf: ((total: number | undefined) => number | null) | undefined,
) {
  // The page's own word: `infiniteScroll.hasNextPage` turns false during a
  // refresh, which would let held rows in and call the list whole.
  const morePages = pages?.at(-1)?.meta.hasNextPage ?? false;
  const drawn =
    overviewRowsOf?.(
      totalCount ?? (morePages ? undefined : loadedRows.length),
    ) ?? null;
  const data = useMemo(
    () => (drawn === null ? loadedRows : loadedRows.slice(0, drawn)),
    [drawn, loadedRows],
  );
  return {
    data,
    heldRows:
      drawn === null || isLoading
        ? null
        : { drawn: data.length, total: totalCount },
  };
}

function useListReadProjection<TFilters, TRow extends BaseListRow>({
  queryClient,
  entity,
  visibility,
  readProjection,
  queryOptions,
  selectedQueryOptions,
}: {
  queryClient: QueryClient;
  entity: BrowserRoutedEntity;
  visibility: ColumnVisibilityState;
  readProjection?: ListReadProjection;
  queryOptions: ListQueryOptionsFn<TFilters, TRow>;
  selectedQueryOptions?: ListQueryOptionsFn<TFilters, TRow>;
}) {
  const listVisibility = useMemo(
    () => listReadVisibility(visibility),
    [visibility],
  );
  const requestedFields = useMemo(
    () => readProjection?.(queryClient, entity, listVisibility),
    [entity, queryClient, readProjection, listVisibility],
  );
  const pageQueryOptions = useMemo(
    (): ListQueryOptionsFn<TFilters, TRow> =>
      requestedFields && selectedQueryOptions
        ? (params) =>
            selectedQueryOptions({ ...params, fields: requestedFields })
        : queryOptions,
    [queryOptions, requestedFields, selectedQueryOptions],
  );
  return { listVisibility, pageQueryOptions };
}

/** Scope the first list page and its subsequent reads to the same inputs. */
function listReadScope(
  queryClient: QueryClient,
  {
    entity,
    groupBy,
    serverTree,
    summaryOnly,
    scopeFilters,
    primarySearchKey,
    columnFilters,
  }: {
    entity: BrowserRoutedEntity;
    groupBy: readonly ListGroupBy[] | undefined;
    serverTree: boolean;
    summaryOnly?: boolean;
    scopeFilters: object | undefined;
    primarySearchKey: string | undefined;
    columnFilters: TableStateReturn["columnFilters"];
  },
) {
  const hasActiveFilter = listReadNeedsCount(
    primarySearchKey,
    columnFilters.map(({ id }) => id),
  );
  return {
    nesting: serverTree
      ? listRootsScope(queryClient, entity, groupBy ?? [])
      : undefined,
    // The footer needs an exact count for summaries and filtered rosters.
    includeCount: summaryOnly || Boolean(scopeFilters || hasActiveFilter),
  };
}

export function useEntityList<
  TData extends BaseListRow,
  TFilters extends object,
>(
  options: FlatEntityListOptions<TData, TFilters>,
): UseEntityListReturn<TData, TFilters, TData>;
export function useEntityList<
  TData extends BaseListRow,
  TFilters extends object,
  TRow extends BaseListRow,
>(
  options: TreeEntityListOptions<TData, TFilters, TRow>,
): UseEntityListReturn<TData, TFilters, TRow>;
export function useEntityList<
  TData extends BaseListRow,
  TFilters extends object,
  TRow extends TData = TData,
>({
  entity,
  queryOptions,
  selectedQueryOptions,
  readProjection,
  buildFilters,
  scopeFilters,
  columns: customColumns,
  filters,
  filterOptions,
  getMappings,
  tableStateOptions,
  bulkActions,
  onInspectRow,
  preview: previewOptions,
  includeCatalogActions,
  selectable,
  deletable,
  initialColumnVisibility,
  columnPriority,
  overviewRowsOf,
  nameClassName,
  nameEditable,
  nameSuffix,
  namePrefix,
  hiddenFilterColumns,
  groupBy,
  groupingChoices,
  onGroupByChange,
  onGroupByDrill,
  summaryOnly,
  tree,
  serverTree = false,
  foldGroups = false,
  nestToggle,
  subject,
}: UseEntityListOptions<TData, TFilters, TRow>): UseEntityListReturn<
  TData,
  TFilters,
  TRow
> {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const choices = groupingChoices ?? metadata.listFields.grouping;
  const routeSearch = routeSearchSchema.parse(useSearch({ strict: false }));
  const groupChoice = groupBy
    ? choices.find(
        (choice) => choice.key === groupBy[0]?.key && choice.reason === null,
      )
    : undefined;
  const groupChoiceKey = groupChoice?.key;
  const tableGrouping = useMemo(
    () =>
      onGroupByChange && {
        choices: choices.flatMap((choice) =>
          (choice.listed ||
            (choice.key === groupChoiceKey &&
              listGroupingMenuKey(queryClient, entity, choice.key) ===
                choice.key)) &&
          choice.reason === null &&
          choice.filter
            ? [
                {
                  key: choice.key,
                  columnId: choice.filter.columnId,
                  label: choice.label,
                  icon: choice.icon,
                },
              ]
            : [],
        ),
        active: groupChoiceKey
          ? listGroupingMenuKey(queryClient, entity, groupChoiceKey)
          : null,
        // A bucketed or levelled section summarizes its column; the rows still
        // differ within it, so that column stays.
        groupedColumnIds: (groupBy ?? []).flatMap((dimension) => {
          if (dimension.bucket || dimension.level) return [];
          const choice = choices.find(({ key }) => key === dimension.key);
          return choice?.filter ? [choice.filter.columnId] : [];
        }),
        onChange: onGroupByChange,
      },
    [choices, groupChoiceKey, groupBy, onGroupByChange, queryClient, entity],
  );
  const inspection = useEntityPreview(
    fixedPreviewEntity(entity, previewOptions),
    previewOptions,
  );
  const effectiveOnInspectRow =
    onInspectRow ?? (previewOptions ? inspection.inspectRow : undefined);

  const effectiveDeletable = useContractDeletable(entity, deletable);
  // Every reference filter loads its live roster here, so an embedded list
  // (Linked transactions) offers pickers without wiring rosters itself.
  // A caller's own `filterOptions` win.
  const referenceFilterOptions = useDeferredReferenceFilterOptions(entity);
  const resolvedFilterOptions = useMemo(
    () =>
      filterOptions
        ? { ...referenceFilterOptions, ...filterOptions }
        : referenceFilterOptions,
    [filterOptions, referenceFilterOptions],
  );

  const hasUnitMappings =
    browserEntityDefinition(entity).list?.hasUnitMappings ?? false;

  // SAFETY: the manifest builder and `scopeFilters` are both typed at this
  // hook boundary as the caller's TFilters contract.
  const manifestBuildFilters = useCallback(
    (ts: TableStateReturn) => {
      const specs = getEntityFilters(queryClient, entity);
      const resolvedFilters = {
        ...buildFiltersFromManifest(
          specs,
          // Reads raw state rather than `getColumnFilter`, which deliberately
          // throws on an array — the builder is the one caller that handles
          // both shapes, per each spec's `kind`.
          filterGetterFromColumnFilters(ts.columnFilters),
        ),
        ...scopeFilters,
      };
      const primarySearch = metadata.summary.primarySearch;
      // A declared column already maps its UI key to the API field (for
      // example name → search). Only custom transports add the key directly.
      if (
        primarySearch &&
        !specs.some((spec) => spec.columnId === primarySearch.key)
      ) {
        const primaryValue = ts.getColumnFilter(primarySearch.key);
        if (primaryValue !== undefined) {
          Object.assign(resolvedFilters, {
            [primarySearch.key]: primaryValue,
          });
        }
      }
      // SAFETY: generated field filters, generated primary search metadata, and
      // caller-owned scope filters are the three declared pieces of TFilters.
      return resolvedFilters as TFilters;
    },
    [entity, queryClient, metadata, scopeFilters],
  );

  const effectiveBuildFilters = buildFilters ?? manifestBuildFilters;
  const serverTableStateOptions = useMemo(
    () =>
      overlayTableStateOptions(
        { syncPaginationToUrl: false },
        tableStateOptions,
      ),
    [tableStateOptions],
  );

  const { tableState, urlSync } = useEntityListTableState({
    entity,
    tableStateOptions: serverTableStateOptions,
  });
  const currentFilters = effectiveBuildFilters(tableState);

  const worklistKey = z
    .string()
    .optional()
    .safeParse(routeSearch.worklist).data;
  const worklist = problemWorklistState(
    entity,
    useProblemContinuation(worklistKey),
    tableState.columnFilters,
    tableState.sorting,
  );
  useDocumentTitle(
    entityListDocumentTitle(queryClient, entity, routeSearch, urlSync),
  );

  const worklistColumns = worklistColumnPresentation(worklist);
  const activeSavedView = useMemo(
    () =>
      activeSavedViewFor(
        viewsForEntity(queryClient, entity),
        tableState.columnFilters,
        tableState.sorting,
      ),
    [entity, queryClient, tableState.columnFilters, tableState.sorting],
  );
  const viewColumns = useMemo(() => {
    if (worklistColumns.transientColumnVisibility) return worklistColumns;
    const savedVisibility = activeSavedView?.layout?.columnVisibility;
    if (!savedVisibility || Object.keys(savedVisibility).length === 0) {
      return worklistColumns;
    }
    return {
      transientColumnVisibility: savedVisibility,
      revealColumns: {
        key: `saved-view:${activeSavedView.id}`,
        visibility: savedVisibility,
      },
    };
  }, [activeSavedView, worklistColumns]);
  const visibility = useEntityListColumnVisibility({
    entity,
    initialColumnVisibility,
    ...viewColumns,
  });
  const { listVisibility, pageQueryOptions } = useListReadProjection({
    queryClient,
    entity,
    visibility: visibility.columnVisibility,
    readProjection,
    queryOptions,
    selectedQueryOptions,
  });
  const [resultMembership, setResultMembership] =
    useState<ListResultMembership>("known");
  // Folding turns off whenever the list is grouped by a dimension.
  const effectiveFoldGroups = foldsGroups(foldGroups, groupBy);
  const infiniteResult = useInfiniteTableList<TFilters, TRow>({
    queryOptions: pageQueryOptions,
    buildFilters: effectiveBuildFilters,
    tableState,
    groupBy,
    ...listReadScope(queryClient, {
      entity,
      groupBy,
      serverTree,
      summaryOnly,
      scopeFilters,
      primarySearchKey: metadata.summary.primarySearch?.key,
      columnFilters: tableState.columnFilters,
    }),
    foldGroups: effectiveFoldGroups,
    resultMembership,
    summaryOnly,
  });

  const {
    data: loadedRows,
    isPreviousData,
    totalCount,
    sums,
    groups,
    isLoading,
    error,
    timing,
    refreshControls,
  } = infiniteResult;
  const listPresentation = listPagePlan(infiniteResult.presentation);
  const { presentedDefaults, displayedColumns, setDisplayedColumns } =
    useNegotiatedListColumns(
      visibility,
      listVisibility,
      listPresentation,
      viewColumns.transientColumnVisibility,
    );
  const presentationState = useEntityListActions<TData>({
    entity,
    deletable: effectiveDeletable,
    bulkActions,
    onInspectRow: effectiveOnInspectRow,
    includeCatalogActions,
    selectable,
    selectionScope: currentFilters,
    listActions: listPresentation?.actions,
  });
  const { data, heldRows } = useDrawnRows(
    loadedRows,
    infiniteResult,
    overviewRowsOf,
  );
  const { setColumnFilters, columnFilters } = tableState;
  const rootBatches = infiniteResult.pages?.[0]?.meta.batches;
  const memberships = useBatchMemberships(
    infiniteResult.memberships,
    groupBy,
    rootBatches,
    metadata.summary.list.tree?.batch?.by,
  );
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Hierarchy drills, newest last. A step whose grouping is no longer current
  // (the member regrouped) is stale and offers no Back.
  const [drillTrail, setDrillTrail] = useState<readonly GroupDrillStep[]>([]);
  const drillInto = useCallback(
    (drill: GroupDrillContext, path: readonly string[]) => {
      const drilled = groupPathFilters(drill, path);
      if (!drilled) return;
      const next = onGroupByDrill ? drilledGroupBy(drill, path) : undefined;
      if (next && onGroupByDrill) {
        const label =
          drill.groups.find((group) => group.key === JSON.stringify(path))
            ?.label ??
          path.at(-1) ??
          "";
        const step = groupDrillStep(
          label,
          drill.groupBy ?? [],
          next,
          columnFilters,
          drilled,
        );
        setDrillTrail((previous) => [
          ...previous.filter(
            (entry) =>
              JSON.stringify(entry.groupBy) !== JSON.stringify(step.groupBy),
          ),
          step,
        ]);
        onGroupByDrill(next);
      }
      setColumnFilters((previous) => withGroupFilters(previous, drilled));
    },
    [columnFilters, onGroupByDrill, setColumnFilters],
  );
  const drillStep = drillTrail.at(-1);
  const drillBack = useMemo((): GroupDrillBack | undefined => {
    if (
      !drillStep ||
      !onGroupByDrill ||
      JSON.stringify(drillStep.groupBy) !== JSON.stringify(groupBy ?? [])
    )
      return undefined;
    return {
      label: drillStep.label,
      onBack: () => {
        setDrillTrail((previous) => previous.slice(0, -1));
        setColumnFilters((previous) => withoutGroupDrill(previous, drillStep));
        onGroupByDrill(drillStep.previousGroupBy);
      },
    };
  }, [drillStep, groupBy, onGroupByDrill, setColumnFilters]);
  const { phaseGrouped, recentDays, hidesOlder } = phaseSections(
    metadata.summary.state,
    groupBy,
    columnFilters,
  );
  const groupConfig = useMemo((): GroupConfig | undefined => {
    if (!groupChoice || !groups) return undefined;
    const drill: GroupDrillContext = {
      groupBy,
      grouping: choices,
      fields: getEntityFilters(queryClient, entity),
      groups,
    };
    const canFilter = (group: ListGroupSummary) =>
      groupPathFilters(drill, group.path) !== undefined;
    return {
      choice: groupChoice,
      groups,
      memberships,
      collapsed: new Set(
        groups
          .filter((group) =>
            collapsedGroups.has(JSON.stringify([entity, groupBy, group.key])),
          )
          .map((group) => group.key),
      ),
      onToggle: (key) =>
        setCollapsedGroups((previous) => {
          const identity = JSON.stringify([entity, groupBy, key]);
          return toggleInSet(previous, identity);
        }),
      canFilter,
      onFilter: (group) => drillInto(drill, group.path),
      // Flat Exclude filters cannot hide just one nested path without also
      // excluding its value under other parents. Keep exclusion at the root scope.
      exclude: (group) => {
        if (group.path.length !== 1 || group.path[0] === undefined)
          return {
            excludeReason:
              "Only top-level sections can exclude records. Collapse this section to close it without changing filters.",
          };
        const field = groupRootField(drill, group.path[0]);
        if (!field)
          return {
            excludeReason:
              "No exact record exclusion is declared for this section.",
          };
        const valueGroup = { ...group, key: field.key };
        const current = columnFilters.find(
          ({ id }) => id === field.spec.columnId,
        )?.value;
        const exclusion = sectionExclusion(
          field.spec,
          valueGroup,
          Array.isArray(current) ? current.map(String) : [],
        );
        if (exclusion.values === null)
          return { excludeReason: exclusion.reason };
        return {
          onExclude: () =>
            setColumnFilters((previous) => {
              const current = previous.find(
                ({ id }) => id === field.spec.columnId,
              )?.value;
              const { values } = sectionExclusion(
                field.spec,
                valueGroup,
                Array.isArray(current) ? current.map(String) : [],
              );
              if (values === null) return previous;
              return [
                ...previous.filter(({ id }) => id !== field.spec.columnId),
                ...(values.length
                  ? [{ id: field.spec.columnId, value: values }]
                  : []),
              ];
            }),
        };
      },
      header: (group) => ({
        labelContent: (
          <PhaseSectionLabel
            phase={phaseGrouped ? group.path.at(-1) : undefined}
          >
            <GroupValueLabel
              depth={group.path.length - 1}
              value={group.path.at(-1) ?? ""}
              label={group.label}
            />
          </PhaseSectionLabel>
        ),
        actions:
          phaseGrouped && group.path.at(-1) === "finished" && hidesOlder ? (
            <button
              type="button"
              className="rounded-sm px-1.5 py-0.5 text-xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onClick={() =>
                setColumnFilters((previous) =>
                  previous.map((filter) =>
                    filter.id === "phase" && Array.isArray(filter.value)
                      ? { ...filter, value: [...filter.value, "older"] }
                      : filter,
                  ),
                )
              }
            >
              Show older
            </button>
          ) : undefined,
        aside: (
          <>
            {phaseGrouped &&
            group.path.at(-1) === "finished" &&
            hidesOlder &&
            recentDays ? (
              <span className="text-muted-foreground tabular-nums">
                last{" "}
                {recentDays === 1
                  ? "24 hours"
                  : `${formatCount(recentDays)} days`}
              </span>
            ) : null}
            <ListEvidenceSummary
              definitions={metadata.summary.list.evidenceMetrics}
              metrics={group.metrics}
            />
            {group.overlapping && (
              <span
                className="text-xs text-muted-foreground"
                title="Records may occur in more than one group. Overall totals count each record once."
              >
                Overlapping
              </span>
            )}
          </>
        ),
        columnTotals: metadata.listFields.metrics.flatMap((metric) => {
          const value = group.metrics?.[metric.key];
          const evidence = metadata.summary.list.evidenceMetrics.find(
            ({ key }) => key === metric.key,
          );
          return value
            ? [
                {
                  columnId: metric.key,
                  label: metric.label,
                  node: evidence ? (
                    <ListMetricValue value={value} format={evidence.format} />
                  ) : (
                    <GroupMetricValue metric={metric} value={value} />
                  ),
                },
              ]
            : [];
        }),
      }),
    };
  }, [
    drillInto,
    entity,
    groupChoice,
    groups,
    setColumnFilters,
    columnFilters,
    collapsedGroups,
    groupBy,
    memberships,
    queryClient,
    choices,
    metadata.summary.list.evidenceMetrics,
    metadata.listFields.metrics,
    phaseGrouped,
    hidesOlder,
    recentDays,
  ]);

  const groupSummary = useMemo((): GroupSummaryModel | undefined => {
    if (!groupBy?.length || !groups) return undefined;
    const drill: GroupDrillContext = {
      groupBy,
      grouping: choices,
      fields: getEntityFilters(queryClient, entity),
      groups,
    };
    return {
      groupBy,
      groups,
      margins: infiniteResult.margins ?? [],
      metrics: infiniteResult.metrics,
      totalCount,
      drillFilters: (path) => groupPathFilters(drill, path),
      // Pivot switches to Table as it drills, so its grouping stays put.
      drill: (path) => {
        const drilled = groupPathFilters(drill, path);
        if (drilled)
          setColumnFilters((previous) => withGroupFilters(previous, drilled));
      },
    };
  }, [
    entity,
    groupBy,
    groups,
    infiniteResult.margins,
    infiniteResult.metrics,
    choices,
    queryClient,
    setColumnFilters,
    totalCount,
  ]);

  const serverTotals = useMemo(
    () => ({ totalCount, sums }),
    [totalCount, sums],
  );

  const mappingsMap = useMemo(
    () => buildMappingsMap(data, getMappings, hasUnitMappings),
    [data, getMappings, hasUnitMappings],
  );

  const shouldUseMappings = hasUnitMappings && getMappings;
  const effectiveMappingsMap = shouldUseMappings ? mappingsMap : null;

  // Columns key on `subject`; an inline resolver was a new function every
  // render, so each list render rebuilt every column and remounted every cell.
  // Cells call it while rendering, so it reads the latest resolver from a ref.
  const resolveSubject = useRef<
    ((row: TData) => EntityActionSubject | null) | null
  >(null);
  resolveSubject.current = subject ? subject.resolve : null;
  const stableSubject = useCallback(
    (row: TData) => resolveSubject.current?.(row) ?? null,
    [],
  );

  // A server tree's status row (loading, error, Load more) is no record.
  const rowActionsGuard =
    tree?.rowIsEntity ?? (serverTree ? isServerTreeRecord : undefined);
  const presentation = useEntityListPresentation<TData>({
    entity,
    pages: infiniteResult.pages,
    columns: customColumns,
    filters,
    filterOptions: resolvedFilterOptions,
    visibility,
    state: presentationState,
    supportsServerSorting: true,
    mappingsMap: effectiveMappingsMap,
    hasUnitMappings,
    nameClassName,
    nameEditable,
    nameSuffix,
    namePrefix,
    hiddenFilterColumns,
    expandable: tree?.expandable ?? serverTree,
    rowLink: tree?.rowLink,
    subject: subject ? stableSubject : undefined,
    rowActionGuard: rowActionsGuard,
  });
  const { allColumns } = presentation;

  // A declared filter no column hosts (a relation scope such as expenses'
  // `productId`) still gets a Filters-menu field. A scope the caller fixes
  // or hides stays out, as does the primary search, which has its own input.
  const scopeKeys = Object.keys(scopeFilters ?? {}).join("|");
  const hiddenFilterKey = (hiddenFilterColumns ?? []).join("|");
  const activeKey = tableState.columnFilters
    .map((filter) => filter.id)
    .join("|");
  const filterFields = useMemo(() => {
    const specs = getEntityFilters(queryClient, entity);
    const menu = new Set(
      menuOnlyFilterSpecs(specs, {
        hostedIds: new Set(allColumns.visit(listReadColumnId)),
        excludedKeys: new Set([
          ...scopeKeys.split("|"),
          ...hiddenFilterKey.split("|"),
          metadata.summary.primarySearch?.key,
        ]),
        activeIds: new Set(activeKey.split("|")),
      }),
    );
    return manifestFilterFields(specs, resolvedFilterOptions, (spec) =>
      menu.has(spec),
    );
  }, [
    activeKey,
    allColumns,
    entity,
    hiddenFilterKey,
    resolvedFilterOptions,
    scopeKeys,
    queryClient,
    metadata,
  ]);

  // Row identity is independent of whether selection happens to be enabled.
  // Index ids transfer virtualizer measurements and row state to the wrong
  // entity when filters, sorting, or accumulated pages change.
  const treeRowKey = tree?.rowKey;
  const getRowId = useCallback(
    (row: TData) => treeRowKey?.(row) ?? row.id,
    [treeRowKey],
  );

  // A server tree's children (or a folded Product group's members) arrive per
  // expanded parent under the list's own filters and sort.
  const treeChildren = useServerTreeChildren<TRow>({
    enabled: serverTree,
    foldMembers: effectiveFoldGroups,
    batches: listTreeBatches(queryClient, entity, groupBy ?? []),
    scope: infiniteResult.scope,
    planFor: infiniteResult.scopedPlan,
    memberPlanFor: infiniteResult.memberPlanFor,
  });
  const foldedMemberRows = useMemo(
    () =>
      effectiveFoldGroups
        ? [...treeChildren.childrenByParent.values()].flatMap(
            (entry) => entry.items,
          )
        : [],
    [effectiveFoldGroups, treeChildren.childrenByParent],
  );
  // Previews, mappings and matching counts read the root rows. A module
  // tree's `nest` may return a different row shape.
  const attachChildren = treeChildren.attach;
  const batchCommands = useBatchCommands<TRow>(
    presentationState.listBulkActions.selectionCommands,
    serverTree ? treeChildren.readBatchMembers : undefined,
  );
  const tableData = useMemo(
    (): TData[] =>
      tree
        ? tree.nest(
            data,
            effectiveFoldGroups ? treeChildren.childrenByParent : undefined,
          )
        : serverTree
          ? attachChildren(data, rootBatches)
          : data,
    [
      data,
      tree,
      effectiveFoldGroups,
      treeChildren.childrenByParent,
      serverTree,
      attachChildren,
      rootBatches,
    ],
  );
  const getSubRows =
    tree?.getSubRows ?? (serverTree ? serverTreeSubRows<TData> : undefined);

  const selectionScope = JSON.stringify([
    entity,
    currentFilters,
    serverTree,
    resultMembership,
  ]);
  const liveSelectionScope = useRef(selectionScope);
  liveSelectionScope.current = selectionScope;
  const selectionController = useRef<AbortController | null>(null);
  const [matchingSelection, setMatchingSelection] = useState<{
    scope: string;
    ids: ReadonlySet<string>;
  } | null>(null);
  useEffect(() => {
    setMatchingSelection(null);
    return () => selectionController.current?.abort();
  }, [selectionScope]);
  const availableRowIds = useMemo(
    () =>
      collectAvailableRowIds({
        // A new query clears the selection, though its old rows stay visible.
        tableData: isPreviousData ? [] : tableData,
        getRowId,
        getSubRows,
        rowActionsGuard,
        matchingIds:
          matchingSelection?.scope === selectionScope
            ? matchingSelection.ids
            : undefined,
        loadedIdsByLeader: effectiveFoldGroups
          ? treeChildren.loadedIdsByLeader
          : undefined,
      }),
    [
      effectiveFoldGroups,
      getRowId,
      getSubRows,
      isPreviousData,
      rowActionsGuard,
      tableData,
      treeChildren.loadedIdsByLeader,
      matchingSelection,
      selectionScope,
    ],
  );
  useEffect(() => {
    presentationState.listBulkActions.onRowSelectionChange?.((current) =>
      reconcileRowSelection(current, availableRowIds),
    );
    // oxlint-disable-next-line react/exhaustive-deps -- The fresh wrapper is intentionally excluded; stable semantic members and scalar keys govern this hook.
  }, [availableRowIds, presentationState.listBulkActions.onRowSelectionChange]);

  const closedGroupUnselectedCount = useMemo(
    () =>
      effectiveFoldGroups
        ? countClosedGroupUnselected(
            data,
            treeChildren.expanded,
            treeChildren.loadedIdsByLeader,
            presentationState.listBulkActions.rowSelection ?? {},
          )
        : 0,
    [
      data,
      effectiveFoldGroups,
      presentationState.listBulkActions.rowSelection,
      treeChildren.expanded,
      treeChildren.loadedIdsByLeader,
    ],
  );

  const treeTableOptions = buildTreeTableOptions(
    tree,
    serverTree,
    effectiveFoldGroups,
    treeChildren,
  );
  const sortFields = useMemo(
    () =>
      metadata.sort?.fields.flatMap((key) => {
        const presentation = listFieldPresentation(queryClient, entity, key);
        return presentation ? [{ key, presentation }] : [];
      }),
    [metadata.sort, queryClient, entity],
  );
  const guardedSelection = useCallback(
    (row: CubbyRow<TData>) => rowActionsGuard?.(row.original) ?? true,
    [rowActionsGuard],
  );
  const enableSelection = presentationState.listBulkActions.enableRowSelection;
  const autoHiddenKey = exactGroupedColumnIds(
    groupBy,
    choices,
    metadata.fields.fields,
    metadata.summary.titleField,
  ).join("\0");
  const autoHiddenColumns = useMemo(
    () => (autoHiddenKey ? autoHiddenKey.split("\0") : undefined),
    [autoHiddenKey],
  );
  const table = useTableConfig({
    valueChangeScope: selectionScope,
    previousRows: isPreviousData,
    data: tableData,
    columns: allColumns,
    tableState,
    totalCount: tableData.length,
    manualPagination: true,
    ...treeTableOptions,
    getRowId,
    enableRowSelection:
      enableSelection && rowActionsGuard ? guardedSelection : enableSelection,
    rowSelection: presentationState.listBulkActions.rowSelection,
    onRowSelectionChange:
      presentationState.listBulkActions.onRowSelectionChange,
    // The declared roster is the default layout: a column hidden by default is
    // not a customization, and Restore default returns to it.
    initialColumnVisibility: presentedDefaults,
    columnVisibility: displayedColumns,
    onColumnVisibilityChange: setDisplayedColumns,
    columnPriority: listPresentation?.columns ?? columnPriority,
    followColumnDefaults: listPresentation !== undefined,
    listActions: listPresentation?.actions,
    rowContentVersion: listPresentation?.actions,
    autoHiddenColumns,
    scrollRestorationId: entity,
    serverTotals,
    closedGroupUnselectedCount,
    filterFields,
    grouping: tableGrouping,
    sortFields,
  });

  const [isSelectingAll, setIsSelectingAll] = useState(false);
  const selectionEntity = listEntities.find(
    (candidate) => candidate === entity,
  );
  const handleSelectAllMatching = useCallback(async () => {
    if (!selectionEntity) return;
    const scope = selectionScope;
    const readSelectionKey = () => {
      const selection = table.atoms.rowSelection?.get() ?? {};
      return JSON.stringify(
        Object.keys(selection)
          .filter((id) => selection[id])
          .sort(),
      );
    };
    const selectedAtStart = readSelectionKey();
    selectionController.current?.abort();
    const controller = new AbortController();
    selectionController.current = controller;
    setIsSelectingAll(true);
    try {
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let expectedCount: number | undefined;
      do {
        const page = await entityList.selectionIds.call(
          {
            entity: selectionEntity,
            filters: z.record(z.string(), z.unknown()).parse(currentFilters),
            ...(serverTree ? { nesting: ROOTS_SCOPE } : {}),
            resultMembership,
            cursor,
            limit: 500,
          },
          { signal: controller.signal },
        );
        if (liveSelectionScope.current !== scope) return;
        if (expectedCount !== undefined && page.totalCount !== expectedCount)
          throw new Error(
            "The matching population changed while selecting records. Select them again.",
          );
        expectedCount = page.totalCount;
        for (const id of page.ids) {
          if (ids.has(id))
            throw new Error(
              "The matching identity pages overlap. Selection was not applied.",
            );
          ids.add(id);
        }
        if (page.nextCursor && cursors.has(page.nextCursor))
          throw new Error(
            "The selection cursor did not advance. Selection was not applied.",
          );
        if (page.nextCursor) cursors.add(page.nextCursor);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      if (liveSelectionScope.current !== scope || controller.signal.aborted)
        return;
      if (readSelectionKey() !== selectedAtStart)
        throw new Error(
          "Selection changed while matching records were loading. Select all matching again to apply it.",
        );
      if (ids.size !== expectedCount)
        throw new Error(
          "The complete matching selection could not be resolved. Select the records again.",
        );
      setMatchingSelection({ scope, ids });
      table.setRowSelection(
        Object.fromEntries([...ids].map((id) => [id, true])),
      );
    } catch (error) {
      if (!controller.signal.aborted) showErrorToast(error);
    } finally {
      if (selectionController.current === controller) {
        selectionController.current = null;
        setIsSelectingAll(false);
      }
    }
  }, [
    selectionEntity,
    resultMembership,
    selectionScope,
    currentFilters,
    serverTree,
    table,
  ]);

  const resolveSelectedRows = useCallback(
    async (ids: string[]) => {
      const scope = selectionScope;
      selectionController.current?.abort();
      const controller = new AbortController();
      selectionController.current = controller;
      setIsSelectingAll(false);
      const records = await loadSelectionRecords({
        ids,
        filters: currentFilters,
        resultMembership,
        queryOptions,
        signal: controller.signal,
      });
      if (liveSelectionScope.current !== scope)
        throw new Error(
          "The list scope changed while checking the action. Select the records again.",
        );
      return records.map((record, index) =>
        constructCubbyRow<TData>(table, record.id, record, index),
      );
    },
    [selectionScope, currentFilters, resultMembership, queryOptions, table],
  );

  const bulkActionBar = presentationState.listBulkActions.config ? (
    <ListBulkActionBar
      table={table}
      config={presentationState.listBulkActions.config}
      state={presentationState.listBulkActions.state}
      resolveSelectedRows={resolveSelectedRows}
      closedGroupUnselectedCount={closedGroupUnselectedCount}
      selectAllMatching={
        selectionEntity && !tree && !subject && !rowActionsGuard
          ? {
              totalCount,
              hasNextPage: infiniteResult.infiniteScroll.hasNextPage,
              loadedCount: data.length,
              onSelectAll: handleSelectAllMatching,
              isSelectingAll,
            }
          : undefined
      }
      disabled={infiniteResult.infiniteScroll.isTransitioning}
    />
  ) : null;

  return {
    listPresentation,
    workbench: {
      entity,
      table,
      isLoading,
      error,
      timing,
      bulkActionBar,
      bulkActionPreview: bulkActionPreview(
        presentationState.listBulkActions.config,
      ),
      rowActions: presentationState.listBulkActions.rowActions,
      actionDialogs: presentationState.listBulkActions.actionDialogs,
      subjectEntity: subject?.entity,
      deleteDialog: presentationState.deleteDialog,
      infiniteScroll: infiniteResult.infiniteScroll,
      refreshControls,
      groupConfig,
      nestToggle,
      batchCommands,
      // A sheet inspector owns the phone tap; do not synthesize a detail link.
      navigation:
        previewOptions?.mobileBehavior === "sheet"
          ? { kind: "none" }
          : undefined,
    },
    currentFilters,
    data,
    heldRows,
    foldedMemberRows,
    // Withhold until the first response lands — the underlying query hooks
    // default totalCount to 0 pre-response, which would otherwise flash
    // "0 …" in the eyebrow before the real count arrives.
    totalCount: isLoading ? undefined : totalCount,
    sums,
    totalLabels: infiniteResult.totalLabels,
    metrics: infiniteResult.metrics,
    unresolvedCount: infiniteResult.unresolvedCount,
    resultMembership,
    setResultMembership,
    inspection,
    groupSummary,
    drillBack,
  };
}

const SECTION_PHASES = ["needs", "active", "finished"] as const;

/** A phase section's label after its role mark; other sections pass through. */
function PhaseSectionLabel({
  phase,
  children,
}: {
  phase: string | undefined;
  children: ReactNode;
}) {
  const known = SECTION_PHASES.find((candidate) => candidate === phase);
  if (!known) return children;
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <SectionPhaseMark phase={known} />
      {children}
    </span>
  );
}
