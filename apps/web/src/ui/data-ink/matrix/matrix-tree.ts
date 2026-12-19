/**
 * Pure tree-flattening and filtering helpers for hierarchical spreadsheets
 * (`HierarchicalSheet`) and cross-tab matrices (`RelationalMatrix`).
 */

export interface MatrixTreeNode<T> {
  id: string;
  parentId: string | null;
  data: T;
}

export interface FlattenedMatrixRow<T> {
  id: string;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  /** False when kept only as ancestor context for a matching descendant. */
  matched: boolean;
  childCount: number;
  data: T;
}

export interface FlattenMatrixTreeOptions<T> {
  expandedIds: ReadonlySet<string>;
  /** Expand every visible branch regardless of `expandedIds` (e.g. search active). */
  forceExpandAll?: boolean;
  /** Optional filter predicate; matching descendants retain their ancestors. */
  predicate?: (node: MatrixTreeNode<T>) => boolean;
  /**
   * Auto-expand ancestor chains of matching rows when `predicate` is set.
   * Defaults to `true` for text search; set `false` for standing scope filters
   * (such as "only with stock/spend") so users can still collapse branches.
   */
  expandMatchingAncestors?: boolean;
  /** Sibling comparator within each parent. */
  compare?: (a: MatrixTreeNode<T>, b: MatrixTreeNode<T>) => number;
}

/**
 * Flatten a parent-linked forest into display rows, keeping ancestor context
 * whenever a predicate filters the tree and guarding against parent cycles.
 */
export function flattenMatrixTree<T>(
  nodes: readonly MatrixTreeNode<T>[],
  options: FlattenMatrixTreeOptions<T>,
): FlattenedMatrixRow<T>[] {
  const {
    expandedIds,
    forceExpandAll = false,
    predicate,
    expandMatchingAncestors = true,
    compare,
  } = options;
  const byId = new Map<string, MatrixTreeNode<T>>();
  for (const node of nodes) {
    byId.set(node.id, node);
  }

  const childrenByParent = new Map<string | null, MatrixTreeNode<T>[]>();
  const pushChild = (parentId: string | null, node: MatrixTreeNode<T>) => {
    const list = childrenByParent.get(parentId);
    if (list) list.push(node);
    else childrenByParent.set(parentId, [node]);
  };

  for (const node of nodes) {
    const parentId =
      node.parentId && node.parentId !== node.id && byId.has(node.parentId)
        ? node.parentId
        : null;
    pushChild(parentId, node);
  }

  if (compare) {
    for (const siblings of childrenByParent.values()) {
      siblings.sort(compare);
    }
  }

  const directMatch = new Set<string>();
  const visible = new Set<string>();
  const expandForFilter = new Set<string>();

  if (predicate) {
    for (const node of nodes) {
      if (!predicate(node)) continue;
      directMatch.add(node.id);
      visible.add(node.id);
      const seen = new Set<string>([node.id]);
      let parentId = node.parentId;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) break;
        visible.add(parent.id);
        if (expandMatchingAncestors) {
          expandForFilter.add(parent.id);
        }
        parentId = parent.parentId;
      }
    }
  }

  const reachableFromRoot = new Set<string>();
  const markReachable = (parentId: string | null) => {
    for (const node of childrenByParent.get(parentId) ?? []) {
      if (reachableFromRoot.has(node.id)) continue;
      reachableFromRoot.add(node.id);
      markReachable(node.id);
    }
  };
  markReachable(null);

  // Break any disconnected parent cycles by promoting their members to root.
  for (const node of nodes) {
    if (reachableFromRoot.has(node.id)) continue;
    pushChild(null, node);
    reachableFromRoot.add(node.id);
    markReachable(node.id);
  }

  const rows: FlattenedMatrixRow<T>[] = [];
  const visited = new Set<string>();

  const walk = (parentId: string | null, depth: number) => {
    const siblings = childrenByParent.get(parentId) ?? [];
    for (const node of siblings) {
      if (visited.has(node.id)) continue;
      if (predicate && !visible.has(node.id)) continue;
      visited.add(node.id);

      const rawChildren = childrenByParent.get(node.id) ?? [];
      const visibleChildren = predicate
        ? rawChildren.filter((child) => visible.has(child.id))
        : rawChildren;
      const hasChildren = visibleChildren.length > 0;
      const expanded =
        hasChildren &&
        (forceExpandAll ||
          expandedIds.has(node.id) ||
          expandForFilter.has(node.id));

      rows.push({
        id: node.id,
        depth,
        hasChildren,
        expanded,
        matched: predicate ? directMatch.has(node.id) : true,
        childCount: visibleChildren.length,
        data: node.data,
      });

      if (expanded) {
        walk(node.id, depth + 1);
      }
    }
  };

  walk(null, 0);

  return rows;
}

/** Return the IDs of every node that has at least one live child. */
export function collectBranchIds<T>(
  nodes: readonly MatrixTreeNode<T>[],
): string[] {
  const ids = new Set(nodes.map((node) => node.id));
  const branches = new Set<string>();
  for (const node of nodes) {
    if (node.parentId && node.parentId !== node.id && ids.has(node.parentId)) {
      branches.add(node.parentId);
    }
  }
  return [...branches];
}
