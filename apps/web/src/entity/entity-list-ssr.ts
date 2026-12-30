import type { Entity } from "@cubby/schemas/entity";
import {
  decodeFilters,
  encodeFilters,
  filterGetterFromColumnFilters,
  resolveOpeningFilters,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { QueryClient } from "@tanstack/react-query";

import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import {
  entityMetadata,
  entityMetadataQueryOptions,
  ensureEntityMetadata,
} from "~/entity/metadata";

import { listGroupingFor, PIVOT_VIEW_ID } from "./entity-list/list-grouping";
import { listNested, listRootsScope } from "./entity-list/list-nesting";
import {
  declaredListReadProjection,
  leadListInput,
  listReadNeedsCount,
  listReadVisibility,
  type ListReadProjection,
} from "./entity-list/list-read-demand";
import type { ListSearch } from "./entity-list/list-slot-types";
import { resolveListView } from "./entity-list/resolve-list-view";
import { getEntityFilterCores } from "./filter-specs-core";
import type { ListEntity } from "./model/list-contracts";
import { entityListDefaultSort } from "./sortable-fields";

type EntityListLoaderArgs = {
  context: { queryClient: QueryClient };
  deps: ListSearch;
  abortController: AbortController;
  preload?: boolean;
};

function hasAdmittedPrimaryMetadata(
  queryClient: QueryClient,
  entity: Entity,
): boolean {
  const queryKey = entityMetadataQueryOptions(entity).queryKey;
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (!query || query.state.status !== "success" || query.state.isInvalidated)
    return false;
  return queryClient.getQueryData(queryKey)?.primary.entity === entity;
}

function resolveOpeningSearchAndFilterIds(
  queryClient: QueryClient,
  entity: Entity,
  search: ListSearch,
): { openingSearch: ListSearch; filterIds: string[] } {
  // The summary carries the same initial filter as the inspector metadata,
  // which is ~350 KB the route loaders would otherwise load on every request.
  const initial = entityMetadata(queryClient, entity).summary.list
    .initialFilter;
  const hasSearchEntries = Object.keys(search).length > 0;
  if (initial.length === 0) {
    if (!hasSearchEntries) return { openingSearch: search, filterIds: [] };
    const decoded = decodeFilters(
      getEntityFilterCores(queryClient, entity),
      search,
    );
    return {
      openingSearch: search,
      filterIds: decoded.map(({ id }) => id),
    };
  }
  const specs = getEntityFilterCores(queryClient, entity);
  const decoded = hasSearchEntries ? decodeFilters(specs, search) : [];
  if (resolveOpeningFilters(decoded, search, initial) !== initial) {
    return {
      openingSearch: search,
      filterIds: decoded.map(({ id }) => id),
    };
  }
  return {
    openingSearch: {
      ...search,
      ...encodeFilters(specs, filterGetterFromColumnFilters<unknown>(initial)),
    },
    filterIds: initial.map(({ id }) => id),
  };
}

/** Bind the standard eager list loader while leaving route options literal. */
export function entityListLoader<E extends ListEntity>(
  entity: E,
  readProjection: ListReadProjection = declaredListReadProjection,
) {
  return async ({
    context,
    deps,
    abortController,
    preload,
  }: EntityListLoaderArgs) => {
    if (abortController.signal.aborted) return;
    if (!hasAdmittedPrimaryMetadata(context.queryClient, entity)) {
      await ensureEntityMetadata(context.queryClient, entity);
      if (abortController.signal.aborted) return;
    }
    const resolvedView = resolveListView(context.queryClient, entity, deps);
    const { view } = resolvedView;
    return ensureEntityListSsr({
      queryClient: context.queryClient,
      entity,
      readProjection,
      search: deps,
      // A slot view (Runs history) owns its reads and its URL keys — `sort`
      // there is `newest|oldest`, not a kernel sort field — so the kernel
      // list is not its first page to hydrate.
      active: typeof view === "string",
      // The table pages a nested tree's roots; Cards and the timeline stay flat.
      nested:
        readProjection.nesting !== "flat" &&
        view === "table" &&
        listNested(context.queryClient, entity, deps),
      signal: abortController.signal,
      preload,
      resolvedView,
    });
  };
}

/**
 * Hydrate exactly the first generic-list page when its route-primary renderer
 * is active. Embedded tables intentionally do not call this helper.
 */
export async function ensureEntityListSsr<E extends ListEntity>(options: {
  queryClient: QueryClient;
  entity: E;
  search: ListSearch;
  active?: boolean;
  defaultSort?: { orderBy: string; direction: "asc" | "desc" };
  nested?: boolean;
  signal?: AbortSignal;
  preload?: boolean;
  readProjection?: ListReadProjection;
  /** Internal: pre-resolved view from `entityListLoader` to avoid re-parsing. */
  resolvedView?: ReturnType<typeof resolveListView>;
}) {
  if (options.active === false || options.signal?.aborted) return;
  if (!hasAdmittedPrimaryMetadata(options.queryClient, options.entity)) {
    await ensureEntityMetadata(options.queryClient, options.entity);
    if (options.signal?.aborted) return;
  }
  const { openingSearch, filterIds } = resolveOpeningSearchAndFilterIds(
    options.queryClient,
    options.entity,
    options.search,
  );
  const { view, requestedView } =
    options.resolvedView ??
    resolveListView(options.queryClient, options.entity, openingSearch);
  // Pivot is viewport-dependent; the mounted renderer owns its summary demand.
  if (requestedView === PIVOT_VIEW_ID) return;
  const defaultSort =
    options.defaultSort ??
    entityListDefaultSort(options.queryClient, options.entity);
  const projection = options.readProjection ?? declaredListReadProjection;
  const fields = projection(
    options.queryClient,
    options.entity,
    listReadVisibility({}),
  );
  const includeCount = listReadNeedsCount(
    entityMetadata(options.queryClient, options.entity).summary.primarySearch
      ?.key,
    filterIds,
  );
  // Timeline owns its arrangement; retained URL dimensions must not
  // preload a grouped query the mounted renderer never consumes.
  const groupBy =
    view === "timeline"
      ? []
      : [
          ...listGroupingFor(
            options.queryClient,
            options.entity,
            openingSearch,
          ),
        ];
  const speculative = options.preload === true;
  const input = compileEntityListInput(
    options.queryClient,
    options.entity,
    openingSearch,
    {
      defaultSort,
      fields,
      includeCount,
      includeTotals: true,
      nesting:
        options.nested && projection.nesting !== "flat"
          ? listRootsScope(options.queryClient, options.entity, groupBy)
          : undefined,
      foldGroups:
        view === "table" &&
        projection.foldGroups === true &&
        groupBy.length === 0,
      groupBy,
    },
  );
  const list = entityListFor(options.entity);
  const baseQuery = list.browserInfiniteQueryOptions(
    input,
    // Initial rendering must not hold the primary read behind the batch timer;
    // hover preloads stay batched and mark themselves speculative.
    speculative ? { speculative: true } : { batch: false },
  );
  const query = speculative
    ? { ...baseQuery, meta: { ...baseQuery.meta, speculative: true } }
    : baseQuery;
  const cancelUnobserved = () => {
    const cached = options.queryClient
      .getQueryCache()
      .find({ queryKey: query.queryKey, exact: true });
    if ((cached?.getObserversCount() ?? 0) === 0) {
      void options.queryClient.cancelQueries({
        queryKey: query.queryKey,
        exact: true,
      });
    }
  };
  if (options.signal?.aborted) return;
  // The mounted table shows these columns first. A hover preload and a
  // server-rendered page only need the whole read.
  if (
    projection.lead &&
    view === "table" &&
    groupBy.length === 0 &&
    !speculative &&
    !import.meta.env.SSR &&
    options.queryClient.getQueryData(query.queryKey) === undefined
  ) {
    const lead = list.selectedListQueryPlan({
      ...input,
      ...leadListInput(
        options.queryClient,
        options.entity,
        projection.lead,
        input,
        listReadVisibility({}),
      ),
    });
    // SILENT: the whole read below owns the list and reports its own failure.
    void options.queryClient.prefetchQuery({
      queryKey: lead.queryKey,
      meta: lead.meta,
      queryFn: ({ signal }) => lead.execute(signal),
    });
  }
  options.signal?.addEventListener("abort", cancelUnobserved, { once: true });
  const removeAbortListener = () =>
    options.signal?.removeEventListener("abort", cancelUnobserved);
  const preload = options.queryClient.ensureInfiniteQueryData(query);
  // A direct request SSRs the page; client navigation starts the identical
  // query without holding the route transition. The mounted list consumes the
  // same cache key in either case.
  if (!import.meta.env.SSR) {
    // SILENT: TanStack Query retains the rejection in its cache keyed by
    // `query.queryKey`; the mounted list re-subscribes to the same key and
    // renders the retained error itself, so nothing here needs to surface it.
    void preload.catch(() => {}).finally(removeAbortListener);
    return;
  }
  try {
    await preload;
  } finally {
    removeAbortListener();
  }
}

/**
 * Mirrors `useTableState`'s opening filters: the entity's declared default
 * applies while the URL names no filter and has not recorded clearing it, so
 * the server-rendered page and the hydrating table share one cache key.
 */
export function searchWithInitialFilter(
  queryClient: QueryClient,
  entity: Entity,
  search: ListSearch,
): ListSearch {
  return resolveOpeningSearchAndFilterIds(queryClient, entity, search)
    .openingSearch;
}
