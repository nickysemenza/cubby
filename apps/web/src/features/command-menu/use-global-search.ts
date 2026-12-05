import type {
  SearchableEntity,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";

import { useMediaSearch } from "~/features/search/use-media-search";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { recordCommandSearch } from "~/lib/perf/perf-store";

import { type QuickAction, quickActions } from "./quick-actions";

const COMMAND_SEARCH_RESULT_LIMIT = 12;
const LEXICAL_DEBOUNCE_MS = 120;
const RELATED_FALLBACK_DEBOUNCE_MS = 350;
const RELATED_FALLBACK_THRESHOLD = 4;

interface UseGlobalSearchResult {
  countsByKind: Record<string, number> | undefined;
  media: ReturnType<typeof useMediaSearch>;
  results: SearchResultGroup[] | undefined;
  relatedResults: SearchResultGroup[];
  isRelatedLoading: boolean;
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

function groupMatchesPrefix(
  group: SearchResultGroup,
  terms: readonly string[],
): boolean {
  if (terms.length === 0) return true;
  const fields: (string | null | undefined)[] = [
    group.primary.title,
    group.primary.subtitle,
    group.primary.id,
    ...group.primary.facts,
  ];
  if (group.kind === "product") {
    fields.push(
      group.bestMatch.title,
      group.bestMatch.subtitle,
      group.bestMatch.matchSnippet,
      ...group.locationPaths,
      ...group.matchedActivity.map((item) => item.title),
    );
  } else {
    fields.push(group.primary.matchSnippet, group.linkedProduct?.title);
  }
  const haystack = fields.filter(Boolean).join(" ").toLocaleLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function computeIsGlobalSearchEmpty(params: {
  isSettled: boolean;
  shouldSearch: boolean;
  isLoading: boolean;
  isRelatedLoading: boolean;
  isFetching: boolean;
  hasError: boolean;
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
    params.hasError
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

/** Keep fast record matches independent of the slower media lookups. */
export function useGlobalSearch(
  searchQuery: string,
  entityKind?: SearchableEntity,
): UseGlobalSearchResult {
  const measurement = useRef({
    query: searchQuery,
    startedAt: performance.now(),
    recorded: false,
  });
  if (measurement.current.query !== searchQuery) {
    measurement.current = {
      query: searchQuery,
      startedAt: performance.now(),
      recorded: false,
    };
  }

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
  const queryInput = shouldSearch ? query : "inactive-command-search";
  const lexical = useQuery({
    ...search.grouped.queryOptions({
      query: queryInput,
      entityKinds: entityKind ? [entityKind] : undefined,
      limit: COMMAND_SEARCH_RESULT_LIMIT,
    }),
    enabled: shouldSearch,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  const current = searchQuery === query;
  const isSettled = current && !lexical.isPlaceholderData;
  const lexicalCount = lexical.data?.groups.length ?? 0;
  // Run semantic AI search automatically in Cmd+K when lexical hits are sparse
  // or empty, so conceptual queries ("tart tropical drink", "garden shears")
  // still produce useful records without adding latency to exact lookups.
  const sparseLexicalResults =
    isSettled &&
    !lexical.isFetching &&
    !lexical.error &&
    lexicalCount < RELATED_FALLBACK_THRESHOLD;
  const mediaExpected =
    mediaScope &&
    (entityKind === "image"
      ? trimmedSearch.length > 0
      : sparseLexicalResults && trimmedSearch.length >= 3);
  const mediaDebouncing = mediaQuery !== searchQuery;
  const media = useMediaSearch(
    mediaQuery,
    mediaExpected && !mediaDebouncing,
    5,
  );
  const shouldSearchRelated =
    sparseLexicalResults &&
    relatedQuery === searchQuery &&
    relatedQuery.trim().length >= 3;
  const related = useQuery({
    ...search.relatedGrouped.queryOptions({
      query: shouldSearchRelated ? relatedQuery : "inactive-command-related",
      entityKinds: entityKind ? [entityKind] : undefined,
      limit: 6,
    }),
    enabled: shouldSearchRelated,
    staleTime: 60_000,
  });

  useEffect(() => {
    const current = measurement.current;
    if (
      !trimmedSearch ||
      query !== searchQuery ||
      lexical.isFetching ||
      lexical.isPlaceholderData ||
      current.recorded
    ) {
      return;
    }
    current.recorded = true;
    recordCommandSearch({
      phase: "lexical",
      durationMs: performance.now() - current.startedAt,
      resultCount: lexical.data?.groups.length ?? 0,
      scoped: Boolean(entityKind),
      queryLength: trimmedSearch.length,
    });
  }, [
    entityKind,
    lexical.data,
    lexical.isFetching,
    lexical.isPlaceholderData,
    query,
    searchQuery,
    trimmedSearch,
  ]);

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

  const rawResults =
    trimmedSearch.length > 0 ? lexical.data?.groups : undefined;

  // When the user types another character, narrow the kept previous results
  // immediately instead of wiping the list to a blank spinner.
  const results = useMemo(() => {
    if (!rawResults) return undefined;
    if (isSettled) return rawResults;
    const terms = trimmedSearch
      .toLocaleLowerCase()
      .split(/\s+/u)
      .filter((term) => term.length > 0);
    const narrowed = rawResults.filter((group) =>
      groupMatchesPrefix(group, terms),
    );
    return narrowed.length > 0 ? narrowed : rawResults;
  }, [isSettled, rawResults, trimmedSearch]);

  const relatedResults = useMemo(() => {
    if (!shouldSearchRelated || related.data?.status !== "ready") return [];
    const primaryKeys = new Set((results ?? []).map((group) => group.key));
    return related.data.groups.filter((group) => !primaryKeys.has(group.key));
  }, [related.data, results, shouldSearchRelated]);

  const isRelatedPendingDebounce =
    sparseLexicalResults &&
    trimmedSearch.length >= 3 &&
    relatedQuery !== searchQuery;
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

  return {
    results,
    countsByKind: isSettled ? lexical.data?.countsByKind : undefined,
    relatedResults,
    isRelatedLoading,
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
      hasError: Boolean(lexical.error),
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
