import type {
  SearchableEntity,
  SearchDiagnostics,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useMemo } from "react";

import { useMediaSearch } from "~/domains/search/ui/use-media-search";
import {
  useSearchLaneTiming,
  useSearchLaneQuery,
  type SearchLaneMetrics,
} from "~/domains/search/ui/use-search-lane-timing";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";

import { type QuickAction, quickActions } from "./quick-actions";

const COMMAND_SEARCH_RESULT_LIMIT = 12;
const LEXICAL_DEBOUNCE_MS = 120;
const RELATED_FALLBACK_DEBOUNCE_MS = 350;

interface UseGlobalSearchResult {
  lexicalDiagnostics: SearchDiagnostics | null;
  relatedDiagnostics: SearchDiagnostics | null;
  laneMetrics: SearchLaneMetrics[];
  countsByKind: Record<string, number> | undefined;
  media: ReturnType<typeof useMediaSearch>;
  results: SearchResultGroup[] | undefined;
  relatedResults: SearchResultGroup[];
  isRelatedLoading: boolean;
  relatedError: unknown;
  relatedStatus: "ready" | "unavailable" | undefined;
  retryRelated: () => void;
  filteredActions: QuickAction[];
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

  const [query] = useDebouncedValue(searchQuery, {
    wait: LEXICAL_DEBOUNCE_MS,
  });
  const [relatedQuery] = useDebouncedValue(searchQuery, {
    wait: RELATED_FALLBACK_DEBOUNCE_MS,
  });
  const [mediaQuery] = useDebouncedValue(searchQuery, { wait: 450 });
  const mediaScope = !entityKind || entityKind === "image";
  const trimmedSearch = searchQuery.trim();
  const shouldSearch = query.trim().length > 0;
  // Query options are constructed even while disabled, so their schema-derived
  // input must remain valid before the user has typed anything.
  const current = searchQuery === query;
  const queryInput =
    shouldSearch && current ? query : "inactive-command-search";
  const { query: lexical, metrics: lexicalMetrics } = useSearchLaneQuery(
    timeline,
    "lexical",
    shouldSearch && current ? "active" : "idle",
    {
      ...search.grouped.queryOptions({
        query: queryInput,
        entityKinds: entityKind ? [entityKind] : undefined,
        limit: COMMAND_SEARCH_RESULT_LIMIT,
      }),
      enabled: shouldSearch && current,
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
  const mediaDebouncing = mediaQuery !== searchQuery;
  const media = useMediaSearch(
    mediaQuery,
    fallbackGate(
      trimmedSearch,
      mediaExpected && !mediaDebouncing,
      !mediaScope || skipFallback,
    ),
    5,
    timeline,
  );
  const shouldSearchRelated = relatedQuery === searchQuery && !skipFallback;
  const { query: related, metrics: semanticMetrics } = useSearchLaneQuery(
    timeline,
    "semantic",
    fallbackGate(trimmedSearch, shouldSearchRelated, skipFallback),
    {
      ...search.relatedGrouped.queryOptions({
        query: shouldSearchRelated ? relatedQuery : "inactive-command-related",
        entityKinds: entityKind ? [entityKind] : undefined,
        limit: 6,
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
    const primaryKeys = new Set((results ?? []).map((group) => group.key));
    return related.data.groups.filter((group) => !primaryKeys.has(group.key));
  }, [related.data, results, shouldSearchRelated]);

  const isRelatedPendingDebounce =
    !skipFallback && relatedQuery !== searchQuery;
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
    lexicalDiagnostics: currentLexical?.diagnostics ?? null,
    relatedDiagnostics: shouldSearchRelated
      ? (related.data?.diagnostics ?? null)
      : null,
    laneMetrics: [
      lexicalMetrics,
      semanticMetrics,
      media.photosMetrics,
      media.documentsMetrics,
    ],
    countsByKind: currentLexical?.countsByKind,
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
