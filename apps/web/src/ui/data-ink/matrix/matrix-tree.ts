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

/** Normalize each parent edge once, and remove the edge that closes a cycle. */
function matrixParents<T>(nodes: readonly MatrixTreeNode<T>[]) {
  const ids = new Set(nodes.map(({ id }) => id));
  const parents = new Map(
    nodes.map(({ id, parentId }) => [
      id,
      parentId && parentId !== id && ids.has(parentId) ? parentId : null,
    ]),
  );
  const done = new Set<string>();
  for (const { id } of nodes) {
    const path = new Set<string>();
    let current: string | null = id;
    while (current !== null && !done.has(current)) {
      path.add(current);
      const parent: string | null = parents.get(current) ?? null;
      if (parent !== null && path.has(parent)) {
        // Use the first member reached as the root of the cyclic component.
        parents.set(parent, null);
        break;
      }
      current = parent;
    }
    for (const visited of path) done.add(visited);
  }
  return parents;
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

  const parents = matrixParents(nodes);
  const childrenByParent = new Map<string | null, MatrixTreeNode<T>[]>();
  const pushChild = (parentId: string | null, node: MatrixTreeNode<T>) => {
    const list = childrenByParent.get(parentId);
    if (list) list.push(node);
    else childrenByParent.set(parentId, [node]);
  };

  for (const node of nodes) pushChild(parents.get(node.id) ?? null, node);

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
      let parentId = parents.get(node.id) ?? null;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) break;
        visible.add(parent.id);
        if (expandMatchingAncestors) {
          expandForFilter.add(parent.id);
        }
        parentId = parents.get(parent.id) ?? null;
      }
    }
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
  const branches = new Set<string>();
  for (const parent of matrixParents(nodes).values()) {
    if (parent !== null) branches.add(parent);
  }
  return [...branches];
}
