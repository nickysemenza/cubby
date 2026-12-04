import type {
  SearchableEntity,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";

import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { recordCommandSearch } from "~/lib/perf/perf-store";

import { type QuickAction, quickActions } from "./quick-actions";

const COMMAND_SEARCH_RESULT_LIMIT = 8;
const LEXICAL_DEBOUNCE_MS = 70;

import { useMediaSearch } from "~/features/search/use-media-search";
interface UseGlobalSearchResult {
  media: ReturnType<typeof useMediaSearch>;
  results: SearchResultGroup[] | undefined;
  filteredActions: QuickAction[];
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  retry: () => void;
  isEmpty: boolean;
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
  const [mediaQuery] = useDebouncedValue(searchQuery, { wait: 450 });
  const mediaScope = !entityKind || entityKind === "image";
  const mediaEnabled =
    mediaScope && mediaQuery === searchQuery && mediaQuery.trim().length > 0;
  const media = useMediaSearch(mediaQuery, mediaEnabled, 5);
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
    staleTime: 30_000,
  });

  useEffect(() => {
    const current = measurement.current;
    if (
      !searchQuery ||
      query !== searchQuery ||
      lexical.isFetching ||
      current.recorded
    ) {
      return;
    }
    current.recorded = true;
    recordCommandSearch({
      phase: "lexical",
      durationMs: performance.now() - current.startedAt,
      resultCount: lexical.data?.length ?? 0,
      scoped: Boolean(entityKind),
      queryLength: searchQuery.trim().length,
    });
  }, [entityKind, lexical.data, lexical.isFetching, query, searchQuery]);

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

  const current = searchQuery === query;
  const results = current && shouldSearch ? lexical.data : undefined;
  const isLoading =
    searchQuery.trim().length > 0 && (!current || lexical.isPending);
  return {
    results,
    media,
    filteredActions,
    isLoading,
    isFetching: lexical.isFetching,
    error: current ? lexical.error : null,
    retry: () => void lexical.refetch(),
    isEmpty:
      current &&
      shouldSearch &&
      !isLoading &&
      !lexical.error &&
      (!mediaScope || mediaEnabled) &&
      !media.pending &&
      !media.photos.length &&
      !media.documents.length &&
      (results?.length ?? 0) === 0 &&
      filteredActions.length === 0,
  };
}
