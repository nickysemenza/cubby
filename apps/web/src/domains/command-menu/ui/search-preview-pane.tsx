import type {
  SearchDestination,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useCommandState } from "cmdk";
import { useEffect, useMemo } from "react";

import { SearchInspectorPane } from "~/domains/search/ui/search-inspector-pane";
import { findSearchSelection } from "~/domains/search/ui/search-results";

const RESULT_VALUE_PREFIX = "result:";
export const searchGroupItemValue = (group: SearchResultGroup): string =>
  RESULT_VALUE_PREFIX + group.primary.id;

/** The search result a highlighted menu item stands for, if it is one. */
export const highlightedSearchResult = (
  groups: readonly SearchResultGroup[],
  // cmdk reports undefined, against its types, while nothing is highlighted.
  itemValue: string | undefined,
) =>
  itemValue?.startsWith(RESULT_VALUE_PREFIX)
    ? findSearchSelection(groups, itemValue.slice(RESULT_VALUE_PREFIX.length))
    : null;

/** Reports the highlighted item to the menu without re-rendering it. */
export function CommandHighlightObserver({
  onHighlight,
}: {
  onHighlight: (itemValue: string | undefined) => void;
}) {
  const value = useCommandState((state) => state.value);
  useEffect(() => onHighlight(value), [onHighlight, value]);
  return null;
}

/**
 * Live inspector adapter for the command palette: reads the highlighted cmdk
 * item across both direct and related AI results and renders the shared
 * `SearchInspectorPane`.
 */
export function CommandSearchPreviewPane({
  results,
  relatedResults,
  onSelect,
}: {
  results: readonly SearchResultGroup[] | undefined;
  relatedResults?: readonly SearchResultGroup[];
  onSelect: (item: SearchDestination) => void;
}) {
  const selectedValue = useCommandState((state) => state.value);

  const activeGroup = useMemo(() => {
    const combined = [...(results ?? []), ...(relatedResults ?? [])];
    return (
      highlightedSearchResult(combined, selectedValue)?.result ??
      combined[0] ??
      null
    );
  }, [relatedResults, results, selectedValue]);

  return (
    <SearchInspectorPane
      group={activeGroup}
      onSelect={onSelect}
      variant="command"
    />
  );
}
