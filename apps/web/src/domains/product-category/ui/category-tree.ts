import type { FanNode } from "~/ui/data-ink/fan-chart-layout";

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
): FanNode {
  const toNode = (row: CategoryTreeInput): FanNode => {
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

const sumTotals = (nodes: readonly FanNode[] = []) =>
  nodes.reduce((sum, { total }) => sum + total, 0);
