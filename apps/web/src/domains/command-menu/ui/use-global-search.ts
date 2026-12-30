import type {
  SearchableEntity,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useMemo } from "react";

import {
  searchRequest,
  useSettledQuery,
  withoutShownResults,
} from "~/domains/search/ui/search-results";
import type { SearchCounts } from "~/domains/search/ui/search-scope-strip";
import { useMediaSearch } from "~/domains/search/ui/use-media-search";
import {
  useSearchLaneTiming,
  useSearchLaneQuery,
  type SearchLaneMetrics,
} from "~/domains/search/ui/use-search-lane-timing";
import type { ActionItem } from "~/entity/actions/action-items";
import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";

import { quickActions } from "./quick-actions";

const COMMAND_SEARCH_RESULT_LIMIT = 12;
const LEXICAL_DEBOUNCE_MS = 120;
const RELATED_FALLBACK_DEBOUNCE_MS = 350;

interface UseGlobalSearchResult {
  laneMetrics: SearchLaneMetrics[];
  counts: SearchCounts | undefined;
  media: ReturnType<typeof useMediaSearch>;
  results: SearchResultGroup[] | undefined;
  relatedResults: SearchResultGroup[];
  isRelatedLoading: boolean;
  relatedError: unknown;
  relatedStatus: "ready" | "unavailable" | undefined;
  retryRelated: () => void;
  filteredActions: ActionItem[];
  /** True only before any results exist for the current non-empty search. */
  isLoading: boolean;
  /** True whenever a newer query is debouncing or fetching in the background. */
  isRefreshing: boolean;
  isFetching: boolean;
  error: unknown;
  retry: () => void;
  isEmpty: boolean;
}

export function computeIsGlobalSearchEmpty(params: {
  isSettled: boolean;
  shouldSearch: boolean;
  isLoading: boolean;
  isRelatedLoading: boolean;
  isFetching: boolean;
  hasError: boolean;
  hasMediaIssue?: boolean;
  mediaExpected: boolean;
  mediaDebouncing: boolean;
  mediaPending: boolean;
  photoCount: number;
  documentCount: number;
  resultCount: number;
  relatedCount: number;
  actionCount: number;
}): boolean {
  if (
    !params.isSettled ||
    !params.shouldSearch ||
    params.isLoading ||
    params.isRelatedLoading ||
    params.isFetching ||
    params.hasError ||
    params.hasMediaIssue
  ) {
    return false;
  }
  if (params.mediaExpected && (params.mediaDebouncing || params.mediaPending)) {
    return false;
  }
  return (
    params.photoCount === 0 &&
    params.documentCount === 0 &&
    params.resultCount === 0 &&
    params.relatedCount === 0 &&
    params.actionCount === 0
  );
}

function hasMediaSearchIssue(
  media: Pick<
    ReturnType<typeof useMediaSearch>,
    "photosError" | "photosStatus" | "documentsError" | "documentsStatus"
  >,
): boolean {
  return (
    Boolean(media.photosError) ||
    media.photosStatus === "unavailable" ||
    Boolean(media.documentsError) ||
    media.documentsStatus === "unavailable"
  );
}

function fallbackGate(query: string, enabled: boolean, skip: boolean) {
  if (enabled) return "active";
  return query && skip ? "skipped" : "idle";
}

/** Keep fast record matches independent of the slower media lookups. */
export function useGlobalSearch(
  searchQuery: string,
  entityKind?: SearchableEntity,
): UseGlobalSearchResult {
  const timeline = useSearchLaneTiming(searchQuery, entityKind, true);

  const { settled: current, ready: shouldSearch } = useSettledQuery(
    searchQuery,
    LEXICAL_DEBOUNCE_MS,
  );
  // Share one fallback debounce across Related, Photos and Documents so the
  // browser batches them into one streaming request and Photos reuses
  // Related's in-flight query embedding in the same isolate.
  const { debounced: fallbackQuery, settled: fallbackSettled } =
    useSettledQuery(searchQuery, RELATED_FALLBACK_DEBOUNCE_MS);
  const mediaScope = !entityKind || entityKind === "image";
  const trimmedSearch = searchQuery.trim();
  const { query: lexical, metrics: lexicalMetrics } = useSearchLaneQuery(
    timeline,
    "lexical",
    shouldSearch ? "active" : "idle",
    {
      ...lexicalSearch.grouped.queryOptions(
        searchRequest(
          searchQuery,
          shouldSearch,
          entityKind,
          COMMAND_SEARCH_RESULT_LIMIT,
        ),
      ),
      enabled: shouldSearch,
      staleTime: 60_000,
    },
  );

  const isSettled = current && !lexical.isPlaceholderData;
  const currentLexical = isSettled ? lexical.data : undefined;
  // Don't start paid lookups when the palette is already full of direct hits.
  // Slow lexical reads never hold up background results or explicit image searches.
  const enoughMatches =
    !entityKind && (currentLexical?.groups.length ?? 0) >= 4;
  const skipFallback = trimmedSearch.length < 3 || enoughMatches;
  const mediaExpected = mediaScope && !skipFallback;
  const mediaDebouncing = !fallbackSettled;
  const media = useMediaSearch(
    fallbackQuery,
    fallbackGate(
      trimmedSearch,
      mediaExpected && !mediaDebouncing,
      !mediaScope || skipFallback,
    ),
    5,
    timeline,
    { documentsMode: "keyword" },
  );
  const shouldSearchRelated = fallbackSettled && !skipFallback;
  const { query: related, metrics: semanticMetrics } = useSearchLaneQuery(
    timeline,
    "semantic",
    fallbackGate(trimmedSearch, shouldSearchRelated, skipFallback),
    {
      ...search.relatedGrouped.queryOptions({
        ...searchRequest(searchQuery, shouldSearchRelated, entityKind, 6),
        rerank: false,
      }),
      enabled: shouldSearchRelated,
      staleTime: 60_000,
    },
  );

  const filteredActions = useMemo(() => {
    if (entityKind) return [];
    if (!searchQuery) return quickActions;
    const normalized = searchQuery.toLowerCase();
    return quickActions.filter(
      (action) =>
        action.name.toLowerCase().includes(normalized) ||
        action.keywords?.some((keyword) =>
          keyword.toLowerCase().includes(normalized),
        ),
    );
  }, [entityKind, searchQuery]);

  const results = trimmedSearch ? currentLexical?.groups : undefined;

  const relatedResults = useMemo(() => {
    if (!shouldSearchRelated || related.data?.status !== "ready") return [];
    return withoutShownResults(related.data.groups, results ?? []);
  }, [related.data, results, shouldSearchRelated]);

  const isRelatedPendingDebounce = !skipFallback && !fallbackSettled;
  const isRelatedLoading =
    isRelatedPendingDebounce || (shouldSearchRelated && related.isFetching);

  const hasVisibleResults =
    (results?.length ?? 0) > 0 || relatedResults.length > 0;
  const isRefreshing =
    trimmedSearch.length > 0 &&
    (!current || lexical.isFetching || lexical.isPlaceholderData);
  const isLoading =
    trimmedSearch.length > 0 &&
    !hasVisibleResults &&
    (!current || lexical.isPending || lexical.isPlaceholderData);

  const hasMediaIssue = hasMediaSearchIssue(media);

  return {
    results,
    laneMetrics: [
      lexicalMetrics,
      semanticMetrics,
      media.photosMetrics,
      media.documentsMetrics,
    ],
    counts: currentLexical,
    relatedResults,
    isRelatedLoading,
    relatedError: shouldSearchRelated ? related.error : null,
    relatedStatus: shouldSearchRelated ? related.data?.status : undefined,
    retryRelated: () => void related.refetch(),
    media,
    filteredActions,
    isLoading,
    isRefreshing,
    isFetching: lexical.isFetching,
    error: isSettled ? lexical.error : null,
    retry: () => void lexical.refetch(),
    isEmpty: computeIsGlobalSearchEmpty({
      isSettled,
      shouldSearch,
      isLoading,
      isRelatedLoading,
      isFetching: lexical.isFetching,
      hasError:
        Boolean(lexical.error) ||
        Boolean(related.error) ||
        related.data?.status === "unavailable",
      hasMediaIssue,
      mediaExpected,
      mediaDebouncing,
      mediaPending: media.pending,
      photoCount: media.photos.length,
      documentCount: media.documents.length,
      resultCount: results?.length ?? 0,
      relatedCount: relatedResults.length,
      actionCount: filteredActions.length,
    }),
  };
}
