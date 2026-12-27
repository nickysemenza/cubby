import type {
  ListGroupBy,
  ListGroupMargin,
  ListGroupMembership,
  ListGroupMetric,
  ListGroupSummary,
  ListNesting,
  ListResultMembership,
} from "@cubby/schemas/pagination";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef } from "react";

import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import {
  infiniteOperationQueryKey,
  isOperationQueryKey,
} from "~/integrations/tanstack-query/operation-catalog";
import type { QueryTiming } from "~/lib/query-timing";

import {
  type ListQueryOptionsFn,
  type ListQueryResponse,
  usePaginatedTableCore,
} from "../table/use-paginated-table-core";
import type { TableStateReturn } from "../table/use-table-state";
import {
  flattenUniquePageItems,
  type IdentifiedListRow,
} from "./infinite-page-utils";
interface UseInfiniteTableListOptions<
  TFilters,
  TData extends IdentifiedListRow,
  TPage extends ListQueryResponse<TData> = ListQueryResponse<TData>,
> {
  queryOptions: ListQueryOptionsFn<TFilters, TData, TPage>;
  buildFilters: (tableState: TableStateReturn) => TFilters;
  /** Shared table state, owned by the caller (one instance per page). */
  tableState: TableStateReturn;
  /** Ordered declared dimensions; membership order precedes record sorting. */
  groupBy?: ListGroupBy[];
  /** A declared tree's scope for the paged rows (`roots` when nested). */
  nesting?: ListNesting;
  /** Opt-in server-side folding of Product groups (web Products list only). */
  foldGroups?: boolean;
  resultMembership?: ListResultMembership;
  includeCount?: boolean;
  /** Request whole-filtered-set totals on page 0 only (default: true). */
  includeTotals?: boolean;
  /** Request page size 0: the counts and group summaries without rows (Pivot). */
  summaryOnly?: boolean;
}

export interface InfiniteScrollControls<
  TData extends IdentifiedListRow = IdentifiedListRow,
> {
  fetchNextPage: () => void;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /** True when the last next-page fetch failed; retry recovers without resetting loaded rows. */
  isFetchNextPageError?: boolean;
  retryNextPage?: () => void;
  /** The row model is not ready for scope-bound actions. */
  isTransitioning: boolean;
  /**
   * Fetch every remaining page (up to `cap` accumulated rows) so all matching
   * rows are in memory, resolving with the full flattened set. Used by "select
   * all N matching": callers select from the RETURNED items, not the table's
   * row model, which hasn't re-rendered with the new pages yet.
   */
  loadAllPages: (cap?: number) => Promise<TData[]>;
}

/** Extra declared filters and a page size for one scoped read (a batch command). */
export type ScopedPlanNarrowing = {
  /** Declared filter ids and their values (`phase: ["active"]`). */
  filters?: Readonly<Record<string, readonly string[]>>;
  pageSize?: number;
};

interface UseInfiniteTableListReturn<
  TData extends IdentifiedListRow,
  TPage extends ListQueryResponse<TData>,
> {
  /** Full page responses retain source-owned metadata, even for empty pages. */
  pages: readonly TPage[] | undefined;
  data: TData[];
  totalCount: number | undefined;
  unresolvedCount?: number;
  /** Server-computed full-filtered-set column sums (footer totals). */
  sums?: Record<string, number>;
  /** The declared list totals as the server words them, by total id. */
  totalLabels?: Record<string, string>;
  metrics?: Record<string, ListGroupMetric>;
  groups?: ListGroupSummary[];
  margins?: ListGroupMargin[];
  memberships?: ListGroupMembership[];
  isLoading: boolean;
  error: Error | null;
  tableState: TableStateReturn;
  /** The query's filters, sort and page size: changes when the roster does. */
  scope: string;
  /**
   * The same filters and sort under another nesting scope — a parent's
   * children page — so a tree's lazy reads share the list's query.
   */
  scopedPlan: (
    nesting: ListNesting,
    pageIndex: number,
    narrow?: ScopedPlanNarrowing,
  ) => ReturnType<ListQueryOptionsFn<unknown, TData, TPage>>;
  /**
   * The same filters and sort for one folded Product group's members, loaded
   * lazily when that folded row is opened.
   */
  memberPlanFor: (
    leaderId: string,
    pageIndex: number,
  ) => ReturnType<ListQueryOptionsFn<unknown, TData, TPage>>;
  timing: QueryTiming;
  infiniteScroll: InfiniteScrollControls<TData>;
  refreshControls: {
    onRefresh: () => Promise<void>;
  };
}

type InfinitePagePosition = number | { pageIndex: number; cursor: string };

/** Read-free plan shared by a scoped provider and its infinite list. */
function useInfiniteTableListPlan<
  TFilters,
  TData extends IdentifiedListRow,
  TPage extends ListQueryResponse<TData>,
>({
  queryOptions,
  buildFilters,
  tableState,
  groupBy,
  nesting,
  foldGroups,
  resultMembership,
  includeCount = false,
  includeTotals = true,
  summaryOnly = false,
}: UseInfiniteTableListOptions<TFilters, TData, TPage>) {
  const { filters, sortParams, pagination, queryParams } =
    usePaginatedTableCore<TFilters, TData, TPage>({
      queryOptions,
      buildFilters,
      tableState,
      groupBy,
      includeCount,
    });

  const pageSize = summaryOnly ? 0 : pagination.pageSize;
  const pageInputFor = useCallback(
    (
      pageIndex: number,
    ): Parameters<ListQueryOptionsFn<TFilters, TData, TPage>>[0] => {
      const params: Parameters<ListQueryOptionsFn<TFilters, TData, TPage>>[0] =
        {
          pagination: { pageIndex, pageSize },
          filters,
        };
      if (includeCount !== undefined) params.includeCount = includeCount;
      params.includeTotals = includeTotals && pageIndex === 0;
      if (queryParams.sort !== undefined) params.sort = sortParams;
      if (groupBy) params.groupBy = groupBy;
      if (nesting) params.nesting = nesting;
      if (foldGroups) params.foldGroups = true;
      if (resultMembership === "unresolved")
        params.resultMembership = resultMembership;
      return params;
    },
    [
      filters,
      includeCount,
      includeTotals,
      groupBy,
      nesting,
      foldGroups,
      resultMembership,
      pageSize,
      queryParams.sort,
      sortParams,
    ],
  );
  const memberPlanFor = useCallback(
    (leaderId: string, pageIndex: number) => {
      const { foldGroups: _omit, ...base } = pageInputFor(pageIndex);
      return queryOptions({
        ...base,
        pagination: { pageIndex, pageSize: 100 },
        foldGroupLeaderId: leaderId,
        includeCount: true,
        includeTotals: false,
      });
    },
    [pageInputFor, queryOptions],
  );
  const scopedPlan = useCallback(
    (scope: ListNesting, pageIndex: number, narrow?: ScopedPlanNarrowing) => {
      const input = pageInputFor(pageIndex);
      return queryOptions({
        ...input,
        ...(narrow?.filters
          ? {
              filters: { ...input.filters, ...narrow.filters },
            }
          : {}),
        ...(narrow?.pageSize
          ? { pagination: { pageIndex, pageSize: narrow.pageSize } }
          : {}),
        nesting: scope,
        includeCount: true,
        includeTotals: false,
      });
    },
    [pageInputFor, queryOptions],
  );

  const firstPageOptions = useMemo(
    () => queryOptions(pageInputFor(0)),
    [pageInputFor, queryOptions],
  );

  const infiniteQueryKey = useMemo(() => {
    const finiteQueryKey = firstPageOptions.queryKey;
    if (isOperationQueryKey(finiteQueryKey)) {
      return infiniteOperationQueryKey(finiteQueryKey);
    }
    return [...finiteQueryKey, "__infinite__"];
  }, [firstPageOptions.queryKey]);

  const pageOptions = useMemo(
    () => (pageParam: InfinitePagePosition) => {
      if (pageParam === 0) return firstPageOptions;
      return typeof pageParam === "number"
        ? queryOptions(pageInputFor(pageParam))
        : queryOptions({
            ...pageInputFor(pageParam.pageIndex),
            cursor: pageParam.cursor,
          });
    },
    [firstPageOptions, pageInputFor, queryOptions],
  );

  return {
    firstPageOptions,
    pageOptions,
    scopedPlan,
    memberPlanFor,
    infiniteQueryKey,
    scope: JSON.stringify(infiniteQueryKey),
  };
}

/**
 * Hook for managing infinite-scrolling table list queries.
 *
 * Uses useInfiniteQuery to accumulate pages client-side.
 * This is the sole server-backed entity-list data path.
 */
export function useInfiniteTableList<
  TFilters,
  TData extends IdentifiedListRow,
  TPage extends ListQueryResponse<TData> = ListQueryResponse<TData>,
>({
  queryOptions,
  buildFilters,
  tableState,
  groupBy,
  nesting,
  foldGroups,
  resultMembership,
  includeCount = false,
  includeTotals = true,
  summaryOnly,
}: UseInfiniteTableListOptions<
  TFilters,
  TData,
  TPage
>): UseInfiniteTableListReturn<TData, TPage> {
  const queryClient = useQueryClient();
  const {
    firstPageOptions,
    pageOptions,
    scopedPlan,
    memberPlanFor,
    infiniteQueryKey,
    scope,
  } = useInfiniteTableListPlan({
    queryOptions,
    buildFilters,
    tableState,
    groupBy,
    nesting,
    foldGroups,
    resultMembership,
    includeCount,
    includeTotals,
    summaryOnly,
  });

  // SAFETY: this adapter narrows TanStack's observer result to the exact
  // page/result members consumed below; queryFn and getNextPageParam carry the
  // same ListQueryResponse<TData> contract.
  const {
    data: infiniteData,
    isLoading,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    isRefetching,
    refetch,
  } = useInfiniteQuery({
    // Query keys own filter, sort and projection scope. Retain cached data for
    // this key on refetch, never rows from a different scope as placeholders.
    queryKey: infiniteQueryKey,
    // The infinite adapter owns a different key but the same operation. Carry
    // the descriptor metadata so root mutation invalidation can still match
    // its entity/cache tags; omitting it left every list permanently stale.
    meta: firstPageOptions.meta,
    queryFn: async ({ pageParam, signal, client, queryKey }) => {
      const options = pageOptions(pageParam);
      return options.execute(
        signal,
        client.getQueryState(queryKey)?.isInvalidated ? "strong" : undefined,
      );
    },
    initialPageParam: 0 satisfies InfinitePagePosition,
    getNextPageParam: (lastPage: TPage): InfinitePagePosition | undefined => {
      const meta = lastPage.meta;
      if (!meta.hasNextPage || meta.nextCursor === null) return undefined;
      const pageIndex = meta.pageIndex + 1;
      return meta.nextCursor
        ? { pageIndex, cursor: meta.nextCursor }
        : pageIndex;
    },
  });

  // Flatten all pages into a single array, with a row-identity backstop for an
  // overlapping or refetched page.
  const flatData = useMemo(
    () => flattenUniquePageItems(infiniteData?.pages),
    [infiniteData],
  );

  // Page 0 asks for whole-set totals while later pages omit them; keep the
  // latest page that carried each aggregate so scrolling preserves the footer
  // and a refresh or filter change replaces it from the new page 0.
  const latestMetaValue = <T>(
    pick: (meta: TPage["meta"]) => T | undefined,
  ): T | undefined => {
    const pages = infiniteData?.pages;
    if (!pages) return undefined;
    for (let index = pages.length - 1; index >= 0; index -= 1) {
      const value = pick(pages[index]!.meta);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const totalCount = infiniteData?.pages[0]?.meta?.totalCount;
  const sums = latestMetaValue((meta) => meta.sums);
  const totalLabels = latestMetaValue((meta) => meta.totalLabels);
  const metrics = latestMetaValue((meta) => meta.metrics);
  const unresolvedCount = latestMetaValue((meta) => meta.unresolvedCount);
  const groups = infiniteData?.pages[0]?.meta?.groups;
  const margins = infiniteData?.pages[0]?.meta?.margins;
  const memberships = useMemo(() => {
    if (
      !infiniteData?.pages.some((page) => page.meta.memberships !== undefined)
    )
      return undefined;
    const seen = new Set<string>();
    return infiniteData.pages.flatMap((page) =>
      (page.meta.memberships ?? []).filter((membership) => {
        const key = JSON.stringify([membership.id, membership.path]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    );
  }, [infiniteData]);
  type FetchResult = Awaited<ReturnType<typeof fetchNextPage>>;
  const nextPageInFlightRef = useRef<{
    request: Promise<FetchResult>;
    startedFetching: boolean;
  } | null>(null);
  const queryScope = scope;
  const activeQueryScopeRef = useRef(queryScope);
  if (activeQueryScopeRef.current !== queryScope) {
    activeQueryScopeRef.current = queryScope;
    nextPageInFlightRef.current = null;
  }
  const latestStateRef = useRef({
    hasNextPage: hasNextPage ?? false,
    pagingBlocked: isRefetching || Boolean(error),
    pages: infiniteData?.pages,
  });
  latestStateRef.current = {
    hasNextPage: hasNextPage ?? false,
    pagingBlocked: isRefetching || Boolean(error),
    pages: infiniteData?.pages,
  };

  // Serialize next-page requests at the callback boundary so duplicate
  // triggers in the same turn coalesce into one fetch, while still allowing
  // immediate chained prefetches once TanStack Query settles `fetchStatus`
  // back to "idle" before a chained `.finally()` microtask flushes.
  const requestNextPage = useCallback(
    (allowErrorRetry = false): Promise<FetchResult | null> => {
      const current = queryClient.getQueryState(infiniteQueryKey);
      if (
        nextPageInFlightRef.current?.startedFetching &&
        current?.fetchStatus !== "fetching"
      ) {
        nextPageInFlightRef.current = null;
      }
      if (
        (current?.fetchStatus === "fetching" && !nextPageInFlightRef.current) ||
        (!allowErrorRetry &&
          (current?.status === "error" ||
            latestStateRef.current.pagingBlocked)) ||
        (allowErrorRetry && isRefetching) ||
        !latestStateRef.current.hasNextPage
      ) {
        return Promise.resolve(null);
      }
      if (nextPageInFlightRef.current)
        return nextPageInFlightRef.current.request;

      const request = fetchNextPage({ cancelRefetch: false }).finally(() => {
        if (nextPageInFlightRef.current?.request === request) {
          nextPageInFlightRef.current = null;
        }
      });
      nextPageInFlightRef.current = {
        request,
        startedFetching:
          queryClient.getQueryState(infiniteQueryKey)?.fetchStatus ===
          "fetching",
      };
      return request;
    },
    [fetchNextPage, infiniteQueryKey, isRefetching, queryClient],
  );

  const guardedFetchNextPage = useCallback(() => {
    void requestNextPage(false);
  }, [requestNextPage]);

  const retryNextPage = useCallback(() => {
    void requestNextPage(true);
  }, [requestNextPage]);

  // Pull every remaining page into memory (bounded), awaiting each fetch's
  // resolved result so we know when the set is complete.
  const loadAllPages = useCallback(
    async (cap = 3000): Promise<TData[]> => {
      let items = flattenUniquePageItems(latestStateRef.current.pages);
      if (latestStateRef.current.pagingBlocked) return items;

      // Guard against an unbounded loop if the server keeps claiming more.
      let guard = 0;
      while (
        latestStateRef.current.hasNextPage &&
        items.length < cap &&
        guard < 100
      ) {
        guard += 1;
        const result = await requestNextPage();
        if (!result) break;
        items = flattenUniquePageItems(result.data?.pages);
        latestStateRef.current = {
          ...latestStateRef.current,
          hasNextPage: result.hasNextPage ?? false,
          pages: result.data?.pages,
        };
      }
      return items;
    },
    [requestNextPage],
  );

  const infiniteScroll = useMemo<InfiniteScrollControls<TData>>(
    () => ({
      fetchNextPage: guardedFetchNextPage,
      // Reconcile retained pages before requesting offsets from their metadata.
      hasNextPage: !isRefetching && !error && (hasNextPage ?? false),
      isFetchingNextPage,
      isFetchNextPageError,
      retryNextPage,
      // A same-key refresh retains the current row model; only a missing
      // first page pauses its scope-bound actions.
      isTransitioning: isLoading,
      loadAllPages,
    }),
    [
      guardedFetchNextPage,
      hasNextPage,
      isFetchingNextPage,
      isFetchNextPageError,
      retryNextPage,
      isLoading,
      isRefetching,
      error,
      loadAllPages,
    ],
  );

  return {
    pages: infiniteData?.pages,
    data: flatData,
    totalCount,
    // Rows and aggregates come from the same query scope. A new scope has no
    // totals until its first page arrives; a same-key refresh retains both.
    sums,
    totalLabels,
    metrics,
    unresolvedCount,
    groups,
    margins,
    memberships,
    isLoading,
    error: error instanceof Error ? error : null,
    tableState,
    scope: queryScope,
    scopedPlan,
    memberPlanFor,
    // Infinite scroll doesn't track per-query timing
    timing: { durationMs: null, isFresh: false },
    infiniteScroll,
    refreshControls: {
      onRefresh: async () => {
        const tags = firstPageOptions.meta?.cacheTags;
        if (!tags?.length) {
          await refetch();
          return;
        }
        const query = { queryKey: infiniteQueryKey, exact: true };
        await queryClient.cancelQueries(query);
        // Invalidation is the existing signal for a strong operation refetch.
        await invalidateOperationTags(queryClient, exactRippleTags(tags));
      },
    },
  };
}
