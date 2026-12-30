/**
 * The parent→children walk under the WBS table (`project-tree.ts`): one
 * orphan-promotion rule, one depth cap, and one cycle guard. Row shapes stay
 * with the caller as the `fold` and `descend` it hands to {@link foldForest}.
 *
 * No React, no DOM, alias-free: this runs under vitest's `unit` project (see
 * vitest.config.ts), same layer as `spend.ts`.
 */

import { MAX_PROJECT_TREE_DEPTH } from "@cubby/schemas/project";

import { groupForest, type ForestNode } from "~/lib/forest";

export type { ForestNode } from "~/lib/forest";

export interface Forest<T extends ForestNode> {
  /**
   * Nodes to start walking from, in input order. A node is a root when it has
   * no parent OR its parent isn't in the input — **orphan promotion**: a child
   * whose parent was filtered out (a chip, a server-side filter) renders as a
   * root instead of vanishing.
   */
  roots: T[];
  /** Direct children by parent id, input order preserved within each group. */
  childrenByParent: Map<string, T[]>;
  /**
   * Nodes whose ancestor chain loops without ever reaching a root — i.e. a
   * genuine parent cycle, unreachable from {@link roots}. Callers can append
   * these when the presentation should keep cyclic projects visible.
   */
  cyclicRoots: T[];
}

export function buildForest<T extends ForestNode>(
  items: readonly T[],
): Forest<T> {
  const byId = new Map(items.map((item) => [item.id, item]));

  const { roots, childrenByParent } = groupForest(
    items,
    (item) => item.id,
    (item) => item.parentProjectId,
  );

  /**
   * Walks `item`'s ancestor chain (ignoring the depth cap) to tell a genuine
   * parent cycle apart from a merely deep-but-acyclic chain: `false` iff the
   * chain revisits a node without reaching a root. Bounded by the number of
   * nodes, so it terminates regardless.
   */
  const hasAcyclicPathToRoot = (item: T): boolean => {
    const seen = new Set<string>();
    let current = item;
    for (;;) {
      if (seen.has(current.id)) return false;
      seen.add(current.id);
      const parentId = current.parentProjectId;
      if (parentId == null) return true;
      // One lookup, not `has` + `get`: a missing parent IS the orphan-root
      // case, so the undefined this guards is the answer rather than an
      // unreachable fallback the type system would otherwise demand.
      const parent = byId.get(parentId);
      if (!parent) return true;
      current = parent;
    }
  };

  const cyclicRoots = items.filter((item) => !hasAcyclicPathToRoot(item));

  return { roots, childrenByParent, cyclicRoots };
}

interface FoldForestOptions<T extends ForestNode> {
  /** Override the starting set. Defaults to `forest.roots`. */
  roots?: readonly T[];
  /** Walk into this node's children? Defaults to always. */
  descend?: (node: T, depth: number) => boolean;
}

/**
 * Depth-capped, cycle-guarded post-order fold over the forest, returning one
 * result per walked root.
 *
 * Each node folds once, using the depth and collapse state of its first
 * encounter. A later root already covered by the walk is skipped. A later
 * parent can reuse a child's fold, including a fold with no children at the
 * depth cap. A cycle-closing edge is dropped when its target is on the stack.
 *
 * The default roots leave cyclic components unreachable. A caller can
 * explicitly opt into other starting nodes.
 */
export function foldForest<T extends ForestNode, R>(
  forest: Forest<T>,
  fold: (node: T, childResults: R[], depth: number) => R,
  options?: FoldForestOptions<T>,
): R[] {
  const { childrenByParent } = forest;
  const onStack = new Set<string>();
  const memo = new Map<string, { value: R }>();

  function visit(node: T, depth: number): R {
    // Box the result so a cached undefined still counts as folded.
    const memoized = memo.get(node.id);
    if (memoized) return memoized.value;

    const childResults: R[] = [];
    if (
      depth < MAX_PROJECT_TREE_DEPTH &&
      (options?.descend?.(node, depth) ?? true)
    ) {
      onStack.add(node.id);
      for (const child of childrenByParent.get(node.id) ?? []) {
        if (onStack.has(child.id)) continue;
        childResults.push(visit(child, depth + 1));
      }
      onStack.delete(node.id);
    }
    const result = fold(node, childResults, depth);
    memo.set(node.id, { value: result });
    return result;
  }

  const results: R[] = [];
  for (const root of options?.roots ?? forest.roots) {
    if (memo.has(root.id)) continue;
    results.push(visit(root, 0));
  }
  return results;
}
