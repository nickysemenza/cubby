import { useMemo, useState } from "react";

import { collectBranchIds, type MatrixTreeNode } from "./matrix-tree";

/**
 * Expand/collapse state for a `flattenMatrixTree` view. Branches start
 * collapsed, or with `expandRoots` one level open, until someone toggles them.
 */
export function useMatrixTreeState<T>(
  nodes: readonly MatrixTreeNode<T>[],
  { expandRoots = false }: { expandRoots?: boolean } = {},
) {
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const branchIds = useMemo(() => collectBranchIds(nodes), [nodes]);
  const expandedIds = useMemo(() => {
    const roots = new Set(
      expandRoots
        ? nodes.filter((node) => node.parentId == null).map((node) => node.id)
        : [],
    );
    return new Set(
      branchIds.filter((id) => overrides.get(id) ?? roots.has(id)),
    );
  }, [branchIds, expandRoots, nodes, overrides]);
  const allExpanded =
    branchIds.length > 0 && expandedIds.size === branchIds.length;
  const setAll = (expanded: boolean) =>
    setOverrides(new Map(branchIds.map((id) => [id, expanded])));

  return {
    expandedIds,
    toggle: (id: string) =>
      setOverrides((current) =>
        new Map(current).set(id, !(current.get(id) ?? expandedIds.has(id))),
      ),
    expandAll: () => setAll(true),
    /** Props for `TreeExpandAllButton`. */
    expandAllProps: {
      allExpanded,
      hasExpandable: branchIds.length > 0,
      onToggleAll: () => setAll(!allExpanded),
    },
  };
}
