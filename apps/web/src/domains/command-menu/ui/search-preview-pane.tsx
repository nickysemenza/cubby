import type {
  SearchDestination,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useCommandState } from "cmdk";
import { useMemo } from "react";

import { SearchInspectorPane } from "~/domains/search/ui/search-inspector-pane";

export function searchGroupItemValue(group: SearchResultGroup): string {
  return group.kind === "product"
    ? `product-${group.primary.id}`
    : `${group.primary.entityKind}-${group.primary.id}`;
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
    if (combined.length === 0) return null;
    return (
      combined.find((group) => searchGroupItemValue(group) === selectedValue) ??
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
