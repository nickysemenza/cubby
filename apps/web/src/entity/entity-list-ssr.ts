import type { Entity } from "@cubby/schemas/entity";
import type { QueryClient } from "@tanstack/react-query";

import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { entityMetadata, ensureEntityMetadata } from "~/entity/metadata";

import { listGroupingFor, PIVOT_VIEW_ID } from "./entity-list/list-grouping";
import { listNested, listRootsScope } from "./entity-list/list-nesting";
import {
  declaredListReadProjection,
  listReadNeedsCount,
  listReadVisibility,
  type ListReadProjection,
} from "./entity-list/list-read-demand";
import type { ListSearch } from "./entity-list/list-slot-types";
import { resolveListView } from "./entity-list/resolve-list-view";
import { getEntityFilters } from "./filter-manifest";
import {
  decodeFilters,
  encodeFilters,
  filterGetterFromColumnFilters,
  resolveOpeningFilters,
} from "./filters";
import type { ListEntity } from "./model/list-contracts";
import { entityListDefaultSort } from "./sortable-fields";

type EntityListLoaderArgs = {
  context: { queryClient: QueryClient };
  deps: ListSearch;
  abortController: AbortController;
  preload?: boolean;
};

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
    await ensureEntityMetadata(context.queryClient, entity);
    const { view } = resolveListView(context.queryClient, entity, deps);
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
}) {
  if (options.active === false) return;
  await ensureEntityMetadata(options.queryClient, options.entity);
  const defaultSort =
    options.defaultSort ??
    entityListDefaultSort(options.queryClient, options.entity);
  const projection = options.readProjection ?? declaredListReadProjection;
  const openingSearch = searchWithInitialFilter(
    options.queryClient,
    options.entity,
    options.search,
  );
  const { view, requestedView } = resolveListView(
    options.queryClient,
    options.entity,
    openingSearch,
  );
  // Pivot is viewport-dependent; the mounted renderer owns its summary demand.
  if (requestedView === PIVOT_VIEW_ID) return;
  const fields = projection(
    options.queryClient,
    options.entity,
    listReadVisibility({}),
  );
  const includeCount = listReadNeedsCount(
    entityMetadata(options.queryClient, options.entity).summary.primarySearch
      ?.key,
    decodeFilters(
      getEntityFilters(options.queryClient, options.entity),
      openingSearch,
    ).map(({ id }) => id),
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
  const baseQuery = entityListFor(options.entity).browserInfiniteQueryOptions(
    compileEntityListInput(options.queryClient, options.entity, openingSearch, {
      defaultSort,
      fields,
      includeCount,
      nesting:
        options.nested && projection.nesting !== "flat"
          ? listRootsScope(options.queryClient, options.entity, groupBy)
          : undefined,
      groupBy,
    }),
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
  // The summary carries the same initial filter as the inspector metadata,
  // which is ~350 KB the route loaders would otherwise load on every request.
  const initial = entityMetadata(queryClient, entity).summary.list
    .initialFilter;
  if (initial.length === 0) return search;
  const specs = getEntityFilters(queryClient, entity);
  if (
    resolveOpeningFilters(decodeFilters(specs, search), search, initial) !==
    initial
  )
    return search;
  return {
    ...search,
    ...encodeFilters(specs, filterGetterFromColumnFilters<unknown>(initial)),
  };
}
