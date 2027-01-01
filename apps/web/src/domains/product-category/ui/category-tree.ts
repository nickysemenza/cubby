import type { RollupNode } from "~/ui/data-ink/rollup-tree";

interface CategoryTreeInput {
  id: string;
  name: string;
  /** The server-nested children (`useServerTree`). */
  subRows?: CategoryTreeInput[];
}

/**
 * One synthetic "All categories" root over the real roots, with each node's
 * direct product count rolled up into its ancestors' totals.
 */
export function buildCategoryHierarchy(
  roots: readonly CategoryTreeInput[],
  directCounts: ReadonlyMap<string, number>,
): RollupNode {
  const toNode = (row: CategoryTreeInput): RollupNode => {
    const children = row.subRows?.map(toNode);
    const own = directCounts.get(row.id) ?? 0;
    return {
      id: row.id,
      name: row.name,
      linked: true,
      own,
      total: own + sumTotals(children),
      ...(children ? { children } : {}),
    };
  };
  const children = roots.map(toNode);
  return {
    id: "__all__",
    name: "All categories",
    linked: false,
    own: 0,
    total: sumTotals(children),
    children,
  };
}

const sumTotals = (nodes: readonly RollupNode[] = []) =>
  nodes.reduce((sum, { total }) => sum + total, 0);
