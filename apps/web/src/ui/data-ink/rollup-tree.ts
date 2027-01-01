import { CHART_PALETTE_VARS } from "~/lib/chart-theme";

/** One node of any tree whose values roll up from child to parent. */
export interface RollupNode {
  id: string;
  name: string;
  /** The value held by this node alone. */
  own: number;
  /** The value held by this node and every descendant. */
  total: number;
  /** False for a group that names no record of its own. */
  linked: boolean;
  /**
   * The node's real color, such as a paint shade. Null draws a hatch for a
   * shade nobody knows; leave it out to take the hue of the top-level branch.
   */
  shade?: string | null;
  children?: RollupNode[];
}

/** A slice has no width for zero or less, so only these children are drawn. */
export const drawnChildren = (node: RollupNode): RollupNode[] =>
  (node.children ?? [])
    .filter((child) => child.total > 0)
    .toSorted((a, b) => b.total - a.total);

/** The highest nodes a chart leaves out because credits outweigh the rest. */
export function negativeNodes(node: RollupNode): RollupNode[] {
  return (node.children ?? []).flatMap((child) =>
    child.total < 0 ? [child] : negativeNodes(child),
  );
}

/** The nodes from the root to `id`, or the root alone when it is not there. */
export function rollupTrail(
  root: RollupNode,
  id: string | undefined,
): RollupNode[] {
  const search = (node: RollupNode): RollupNode[] | null => {
    if (node.id === id) return [node];
    for (const child of node.children ?? []) {
      const found = search(child);
      if (found) return [node, ...found];
    }
    return null;
  };
  return (id && search(root)) || [root];
}

const TINTS = [100, 78, 58, 44] as const;

/**
 * Each branch below the first fork takes its own hue, paler at every level, so
 * a slice keeps its color while the chart zooms. Null marks an unknown shade.
 */
export function branchColors(root: RollupNode): Map<string, string | null> {
  let fork = root;
  while (fork.children?.length === 1 && fork.children[0])
    fork = fork.children[0];
  const colors = new Map<string, string | null>();
  const paint = (node: RollupNode, hue: string, depth: number) => {
    const tint = TINTS[Math.min(depth, TINTS.length - 1)];
    colors.set(
      node.id,
      node.shade === undefined
        ? `color-mix(in oklab, ${hue} ${tint}%, var(--card))`
        : node.shade,
    );
    for (const child of node.children ?? []) paint(child, hue, depth + 1);
  };
  paint(root, "var(--chart-neutral)", 0);
  drawnChildren(fork).forEach((branch, index) =>
    paint(
      branch,
      CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length] ??
        CHART_PALETTE_VARS[0],
      0,
    ),
  );
  return colors;
}

const leafCount = (node: RollupNode): number => {
  const children = drawnChildren(node);
  return children.length
    ? children.reduce((sum, child) => sum + leafCount(child), 0)
    : 1;
};

export const drawnDepth = (node: RollupNode): number =>
  Math.max(0, ...drawnChildren(node).map((child) => 1 + drawnDepth(child)));

export interface Slice {
  node: RollupNode;
  value: number;
  children: Slice[];
}

/**
 * The slices under one node, each child sized inside its parent. What a parent
 * holds directly stays an empty gap outside it.
 */
export function slicesOf(
  focus: RollupNode,
  {
    equal,
    maxRings,
  }: {
    /** Give every end node the same width instead of sizing it by value. */
    equal: boolean;
    maxRings: number;
  },
): Slice[] {
  const weigh = (node: RollupNode) => (equal ? leafCount(node) : node.total);
  const below = (parent: RollupNode, room: number, rings: number): Slice[] => {
    if (rings === 0) return [];
    const children = drawnChildren(parent);
    const sum = children.reduce((total, child) => total + weigh(child), 0);
    // A credit beside them can leave the children worth more than their parent.
    const scale = room / Math.max(weigh(parent), sum);
    return children.map((node) => {
      const value = weigh(node) * scale;
      return { node, value, children: below(node, value, rings - 1) };
    });
  };
  return below(focus, weigh(focus), maxRings);
}
