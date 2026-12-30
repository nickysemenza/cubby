import {
  useQueries,
  useQuery,
  type UseQueryResult,
} from "@tanstack/react-query";
import { uniq } from "es-toolkit";
import { useMemo } from "react";

import { ingredient } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";

/** A matched ingredient (DB row), or `null` when looked up but not found. */
export type IngredientMatch = {
  id: string;
  name: string;
  aliases: string[];
};

/** Lowercased ingredient name → match (or `null` = looked up, no match). A name
 * absent from the map means "not looked up yet" (still loading / disabled). */
export type IngredientMatchMap = Map<string, IngredientMatch | null>;

function addMatches(
  map: IngredientMatchMap,
  data: Record<string, IngredientMatch | null> | undefined,
) {
  for (const [name, match] of Object.entries(data ?? {})) {
    map.set(name.toLowerCase(), match);
  }
}

/**
 * Batched ingredient-name → DB-match lookup. One `ingredient.matchNames` query
 * for the whole `names` list (exact, case-insensitive, on name or alias) instead
 * of one `getByName` per name. Shared by the cookbook importer (per-recipe) and
 * the recipe form. Keep `names` scoped (e.g. one recipe's worth) so the request
 * stays within the server operation's bounded input size.
 */
export function useIngredientMatches(
  names: string[],
  opts?: { enabled?: boolean },
) {
  const uniqueNames = useMemo(
    () => uniq(names.filter((n) => n.length > 0)),
    [names],
  );
  const enabled = (opts?.enabled ?? true) && uniqueNames.length > 0;

  const { data, isLoading } = useQuery({
    ...ingredient.matchNames.queryOptions({ names: uniqueNames }),
    enabled,
  });

  const matchMap = useMemo<IngredientMatchMap>(() => {
    const m: IngredientMatchMap = new Map();
    addMatches(m, data);
    return m;
  }, [data]);

  return { matchMap, isLoading: enabled && isLoading };
}

const INGREDIENT_MATCH_CHUNK_SIZE = 250;

function combineChunkedIngredientMatches(
  results: Array<UseQueryResult<Record<string, IngredientMatch | null>>>,
): { matchMap: IngredientMatchMap; isLoading: boolean } {
  const matchMap: IngredientMatchMap = new Map();
  let isLoading = false;
  for (const result of results) {
    if (result.isLoading) isLoading = true;
    addMatches(matchMap, result.data);
  }
  return { matchMap, isLoading };
}

/**
 * Book-level chunked ingredient-name → DB-match lookup.
 *
 * Deduplicates and deterministically sorts `names`, splits them into bounded
 * `ingredient.matchNames` chunks of 250, and merges all responses into a
 * single memoized {@link IngredientMatchMap} so virtualized recipe cards do not
 * fire per-card queries while scrolling.
 */
export function useChunkedIngredientMatches(
  names: string[],
  opts?: { enabled?: boolean },
) {
  const chunks = useMemo(() => {
    const uniqueSorted = uniq(names.filter((n) => n.length > 0)).sort((a, b) =>
      a.localeCompare(b),
    );
    const grouped: string[][] = [];
    for (let i = 0; i < uniqueSorted.length; i += INGREDIENT_MATCH_CHUNK_SIZE) {
      grouped.push(uniqueSorted.slice(i, i + INGREDIENT_MATCH_CHUNK_SIZE));
    }
    return grouped;
  }, [names]);

  const enabled = (opts?.enabled ?? true) && chunks.length > 0;
  const queries = useMemo(
    () =>
      enabled
        ? chunks.map((chunk) =>
            ingredient.matchNames.queryOptions({ names: chunk }),
          )
        : [],
    [chunks, enabled],
  );

  const combined = useQueries({
    queries,
    combine: combineChunkedIngredientMatches,
  });

  return {
    matchMap: combined.matchMap,
    isLoading: combined.isLoading,
  };
}
