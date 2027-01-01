import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { LocationTreeNode } from "@cubby/schemas/location";
import { useQuery } from "@tanstack/react-query";
import { sumBy } from "es-toolkit";
import { useMemo } from "react";

import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { useHydratedLoading } from "~/lib/hooks/use-hydrated";
import type { RollupNode } from "~/ui/data-ink/rollup-tree";

/** Project the persisted location tree for the hierarchy visualizations. */
export function useLocationHierarchy() {
  const locations = useQuery(location.makeTree.queryOptions());
  const isLoading = useHydratedLoading(locations.isLoading);

  const hierarchyData = useMemo(() => {
    const home = locations.data?.[0];
    if (!home) return null;

    function transformNode(location: LocationTreeNode): RollupNode {
      const children = location.children?.map(transformNode);
      // Read the persisted rollup (location.valuation) — direct = this location,
      // total = direct + all descendants (already rolled up server-side).
      const v = fieldValueOf(location.fields.valuation);
      const directCount = v?.directItemCount ?? location.directItemCount ?? 0;

      const totalCount =
        v?.totalItemCount ??
        directCount + sumBy(children ?? [], (c) => c.total);

      return {
        name: location.name,
        id: location.id,
        linked: true,
        own: directCount,
        total: totalCount,
        children: children?.length ? children : undefined,
      };
    }

    // `makeTree` has one canonical root: the real Home Location. Keeping that
    // row as the hierarchy root makes every visual surface linkable and avoids
    // inventing a fake aggregate with a non-location shortcode.
    return transformNode(home);
  }, [locations.data]);

  return {
    data: isLoading ? null : hierarchyData,
    isLoading,
    isError: locations.isError,
    error: locations.error,
    refetch: locations.refetch,
  };
}
