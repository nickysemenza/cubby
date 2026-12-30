import type {
  ListGroupBy,
  ListGroupMargin,
  ListGroupMembership,
  ListGroupMetric,
  ListGroupSummary,
  ListNesting,
  ListResultMembership,
} from "@cubby/schemas/pagination";
import {
  type QueryKey,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useMemo, useRef } from "react";
import { z } from "zod";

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
  /** The first page with only its fast columns, shown until the whole page loads. */
  leadQueryOptions?: ListQueryOptionsFn<TFilters, TData, TPage>;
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

export interface InfiniteScrollControls {
  fetchNextPage: () => void;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /** True when the last next-page fetch failed; retry recovers without resetting loaded rows. */
  isFetchNextPageError?: boolean;
  retryNextPage?: () => void;
  /** The row model is not ready for scope-bound actions. */
  isTransitioning: boolean;
}

/**
 * What `data` holds: this query's own rows, the same rows with only their lead
 * columns, or the rows of the query it replaces.
 */
export type ListRowsPhase = "current" | "lead" | "previous";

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
  rowsPhase: ListRowsPhase;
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
  infiniteScroll: InfiniteScrollControls;
  refreshControls: {
    onRefresh: () => Promise<void>;
  };
}

type InfinitePagePosition = number | { pageIndex: number; cursor: string };

const queryShape = z.looseObject({
  input: z
    .looseObject({})
    .refine((input) => !input.groupBy && !input.nesting)
    .transform(
      ({ filters: _filters, sort: _sort, includeCount: _count, ...shape }) =>
        JSON.stringify(shape),
    ),
});

/**
 * Whether one flat list's rows can stand in for another's while it loads: they
 * differ only in what they filter and sort by, so every column reads the same.
 */
function sameRowShape(previous: QueryKey | undefined, next: QueryKey) {
  const [before, after] = [previous, next].map((key) =>
    queryShape.safeParse(key?.at(-1)),
  );
  return (
    before?.success === true &&
    after?.success === true &&
    before.data.input === after.data.input
  );
}

/** Read-free plan shared by a scoped provider and its infinite list. */
function useInfiniteTableListPlan<
  TFilters,
  TData extends IdentifiedListRow,
  TPage extends ListQueryResponse<TData>,
>({
  queryOptions,
  leadQueryOptions,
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
          includeCount,
          includeTotals: includeTotals && pageIndex === 0,
        };
      // Page 0 carries the whole list's metrics.
      if (pageIndex > 0 && !groupBy) params.includeSummaries = false;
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

  const leadOptions = useMemo(
    () => leadQueryOptions?.(pageInputFor(0)),
    [leadQueryOptions, pageInputFor],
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
    leadOptions,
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
>(
  options: UseInfiniteTableListOptions<TFilters, TData, TPage>,
): UseInfiniteTableListReturn<TData, TPage> {
  const queryClient = useQueryClient();
  const {
    firstPageOptions,
    leadOptions,
    pageOptions,
    scopedPlan,
    memberPlanFor,
    infiniteQueryKey,
    scope,
  } = useInfiniteTableListPlan(options);

  // SAFETY: this adapter narrows TanStack's observer result to the exact
  // page/result members consumed below; queryFn and getNextPageParam carry the
  // same ListQueryResponse<TData> contract.
  const {
    data: shownData,
    isPlaceholderData,
    isLoading: isPending,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    isRefetching,
    refetch,
  } = useInfiniteQuery({
    queryKey: infiniteQueryKey,
    // Typing in the search box keeps the old rows on screen instead of
    // blanking the table on each query. They are marked `previous` below, so
    // nothing counts, selects or acts on them.
    placeholderData: (previous, previousQuery) =>
      sameRowShape(previousQuery?.queryKey, infiniteQueryKey)
        ? previous
        : undefined,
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

  const infiniteData = isPlaceholderData ? undefined : shownData;
  const isLoading = isPending || isPlaceholderData;

  // The same rows with fewer columns, which the page reads much faster. The
  // whole page stays the owner of the list: it replaces these once it arrives.
  const { data: leadPage } = useQuery({
    queryKey: leadOptions?.queryKey ?? ["no-lead-read"],
    meta: leadOptions?.meta,
    queryFn: ({ signal }) => {
      if (!leadOptions) throw new Error("This list has no lead read");
      return leadOptions.execute(signal);
    },
    enabled: leadOptions !== undefined && isLoading,
  });
  const lead = isLoading ? leadPage : undefined;
  const rowsPhase: ListRowsPhase = lead
    ? "lead"
    : isPlaceholderData
      ? "previous"
      : "current";

  // Flatten all pages into a single array, with a row-identity backstop for an
  // overlapping or refetched page.
  const flatData = useMemo(
    () => flattenUniquePageItems(lead ? [lead] : shownData?.pages),
    [lead, shownData],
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
  const activeQueryScopeRef = useRef(scope);
  if (activeQueryScopeRef.current !== scope) {
    activeQueryScopeRef.current = scope;
    nextPageInFlightRef.current = null;
  }
  const latestState = {
    hasNextPage: hasNextPage ?? false,
    pagingBlocked: isLoading || isRefetching || Boolean(error),
  };
  const latestStateRef = useRef(latestState);
  latestStateRef.current = latestState;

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

  const infiniteScroll = useMemo<InfiniteScrollControls>(
    () => ({
      fetchNextPage: guardedFetchNextPage,
      // Reconcile retained pages before requesting offsets from their metadata.
      hasNextPage:
        !isLoading && !isRefetching && !error && (hasNextPage ?? false),
      isFetchingNextPage,
      isFetchNextPageError,
      retryNextPage,
      // A same-key refresh retains the current row model; only a missing
      // first page pauses its scope-bound actions.
      isTransitioning: isLoading,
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
    ],
  );

  return {
    pages: infiniteData?.pages,
    data: flatData,
    rowsPhase,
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
    tableState: options.tableState,
    scope,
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
