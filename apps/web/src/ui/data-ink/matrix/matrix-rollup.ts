import { addSuggested } from "~/lib/suggested-spend";

/**
 * Shared accumulator and tree-root helpers for hierarchical matrix rollups
 * (`RelationalMatrix` / `HierarchicalSheet` domains).
 */

/** Base spend/count metric rolled up across expense analysis matrix cells. */
export interface SpendCellMetric {
  netCents: number;
  count: number;
  unpricedCount: number;
  /** The part of `netCents` whose category is only an AI suggestion. */
  suggestedCents?: number;
}

/** Merge a `SpendCellMetric` delta into `existing` in place. */
export function mergeSpendCellMetric(
  existing: SpendCellMetric,
  delta: SpendCellMetric,
): void {
  existing.netCents += delta.netCents;
  existing.count += delta.count;
  existing.unpricedCount += delta.unpricedCount;
  existing.suggestedCents = addSuggested(
    existing.suggestedCents,
    delta.suggestedCents,
  );
}

/** Accumulate a metric delta into `target[key]`, cloning on first insert. */
export function addMetric<M extends object>(
  target: Map<string, M>,
  key: string,
  delta: M,
  merge: (existing: M, delta: M) => void,
): void {
  const existing = target.get(key);
  if (existing) {
    merge(existing, delta);
  } else {
    target.set(key, { ...delta });
  }
}

/** Accumulate a metric delta into a two-level `(outerKey, innerKey)` map. */
export function addNestedMetric<M extends object>(
  outer: Map<string, Map<string, M>>,
  outerKey: string,
  innerKey: string,
  delta: M,
  merge: (existing: M, delta: M) => void,
): void {
  let inner = outer.get(outerKey);
  if (!inner) {
    inner = new Map();
    outer.set(outerKey, inner);
  }
  addMetric(inner, innerKey, delta, merge);
}

/**
 * Walk live ancestor links starting at `startId`, guarding against cycles,
 * and accumulate `delta` into both `rowTotals` and `splitsByRow[row][colKey]`.
 */
export function accumulateMatrixAncestors<M extends object>({
  startId,
  colKey,
  delta,
  hasNode,
  parentOf,
  rowTotals,
  splitsByRow,
  merge,
}: {
  startId: string;
  colKey: string;
  delta: M;
  hasNode: (id: string) => boolean;
  parentOf: (id: string) => string | null | undefined;
  rowTotals: Map<string, M>;
  splitsByRow: Map<string, Map<string, M>>;
  merge: (existing: M, delta: M) => void;
}): void {
  const seen = new Set<string>();
  let cursor: string | null | undefined = startId;
  while (cursor && hasNode(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    addMetric(rowTotals, cursor, delta, merge);
    addNestedMetric(splitsByRow, cursor, colKey, delta, merge);
    cursor = parentOf(cursor);
  }
}

/**
 * Walk `parentId` links from `id` to its top-level live root, stopping safely
 * if a cycle is encountered (returning the original `id`).
 */
export function findMatrixTreeRootId<T extends { parentId?: string | null }>(
  nodesById: ReadonlyMap<string, T>,
  id: string,
): string {
  const seen = new Set<string>();
  let cursor = id;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const parentId = nodesById.get(cursor)?.parentId;
    if (!parentId || !nodesById.has(parentId)) return cursor;
    cursor = parentId;
  }
  return id;
}
