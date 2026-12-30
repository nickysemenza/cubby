import type {
  SearchableEntity,
  SearchFoldedSibling,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useMemo, useRef } from "react";

import {
  type SearchCounts,
  type SearchScopeCounts,
  searchScopeCounts,
} from "./search-scope-strip";

/**
 * What the command menu and full Search agree on: when a typed query is ready
 * to send, which record a result is, and which results repeat one already
 * shown. Each surface keeps its own delays, limits and lane gates.
 */

/** A typed query and whether typing has paused for `wait` ms on it. */
export function useSettledQuery(draft: string, wait: number) {
  const [debounced] = useDebouncedValue(draft, { wait });
  const settled = debounced === draft;
  return {
    debounced,
    settled,
    ready: settled && draft.trim().length > 0,
  };
}

/** Disabled queries still build and validate their options, so stay valid. */
export const searchRequest = (
  query: string,
  ready: boolean,
  entityKind: SearchableEntity | undefined,
  limit: number,
) => ({
  query: ready ? query : "inactive-search",
  entityKinds: entityKind ? [entityKind] : undefined,
  limit,
});

/**
 * Per-type counts from the unscoped search, kept while a type filter narrows
 * the same query so the filter strip never drops a chip.
 */
export function useUnscopedCounts(
  query: string,
  unscoped: SearchCounts | undefined,
  scoped: boolean,
): SearchScopeCounts | null {
  const kept = useRef<{
    query: string;
    counts: SearchScopeCounts;
  } | null>(null);
  return useMemo(() => {
    if (!query) return null;
    if (!scoped && unscoped) {
      const counts = searchScopeCounts(unscoped);
      kept.current = { query, counts };
      return counts;
    }
    return kept.current?.query === query ? kept.current.counts : null;
  }, [query, unscoped, scoped]);
}

/**
 * A folded sibling as its own result. It stays the sibling's record even when
 * its best match was a linked record such as an expense.
 */
export const foldedSiblingGroup = ({
  primary,
  bestMatch,
}: SearchFoldedSibling): SearchResultGroup => ({
  kind: "entity",
  key: `${primary.entityKind}:${primary.id}`,
  primary: { ...bestMatch, ...primary },
  linkedProduct: null,
});

function withSiblings(
  group: SearchResultGroup,
  siblings: SearchFoldedSibling[],
  foldedKind: SearchResultGroup["foldedKind"],
): SearchResultGroup {
  const { foldedSiblings: _, foldedKind: __, ...leader } = group;
  return siblings.length > 0
    ? { ...leader, foldedSiblings: siblings, foldedKind }
    : leader;
}

/**
 * Drop records `shown` already lists, folded siblings included. A family that
 * loses its leader is led by its next unseen sibling, so nothing new is hidden.
 */
export function withoutShownResults(
  groups: readonly SearchResultGroup[],
  shown: readonly SearchResultGroup[],
): SearchResultGroup[] {
  const seen = new Set(
    shown.flatMap((group) => [
      group.primary.id,
      ...(group.foldedSiblings ?? []).map((sibling) => sibling.primary.id),
    ]),
  );
  return groups.flatMap((group) => {
    const siblings = group.foldedSiblings ?? [];
    const unseen = siblings.filter((sibling) => !seen.has(sibling.primary.id));
    if (!seen.has(group.primary.id))
      return unseen.length === siblings.length
        ? [group]
        : [withSiblings(group, unseen, group.foldedKind)];
    const [next, ...rest] = unseen;
    return next
      ? [withSiblings(foldedSiblingGroup(next), rest, group.foldedKind)]
      : [];
  });
}

/** Drop items `shown` already lists, and repeats within `items`. */
export function withoutShownItems<Item extends { id: string }>(
  items: readonly Item[],
  shown: readonly { id: string }[],
): Item[] {
  const seen = new Set(shown.map((item) => item.id));
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

export interface SearchSelection {
  /** The selected record's shortcode. */
  id: string;
  /** The result row holding it. */
  row: SearchResultGroup;
  /** What to inspect: the row itself, or the folded sibling on its own. */
  result: SearchResultGroup;
  isFoldedSibling: boolean;
}

/** Find a record among the results, looking inside folded families. */
export function findSearchSelection(
  groups: readonly SearchResultGroup[],
  id: string | null | undefined,
): SearchSelection | null {
  if (!id) return null;
  for (const row of groups) {
    if (row.primary.id === id)
      return { id, row, result: row, isFoldedSibling: false };
    const sibling = row.foldedSiblings?.find((item) => item.primary.id === id);
    if (sibling)
      return {
        id,
        row,
        result: foldedSiblingGroup(sibling),
        isFoldedSibling: true,
      };
  }
  return null;
}
