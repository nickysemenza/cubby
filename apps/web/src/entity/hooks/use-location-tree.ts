import { useQuery } from "@tanstack/react-query";

import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";

/**
 * Shared fetch for the canonical location tree (`location.makeTree`).
 *
 * Used by the tree-graph and tree-view visualizations, which each transform the
 * result their own way. For inventory-weighted hierarchies (treemap, sunburst),
 * use `useLocationHierarchy` instead — it adds per-location inventory counts.
 */
export function useLocationTree() {
  const hydrated = useHydrated();
  const query = useQuery(location.makeTree.queryOptions());
  return {
    ...query,
    data: hydrated ? query.data : undefined,
    isLoading: !hydrated || query.isLoading,
  };
}
