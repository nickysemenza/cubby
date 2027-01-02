import {
  accumulateMatrixAncestors,
  addMetric,
  mergeSpendCellMetric,
  type SpendCellMetric,
} from "~/ui/data-ink/matrix/matrix-rollup";

export const UNASSIGNED_COLUMN_KEY = "__unassigned__";

interface ProjectMatrixNode<Id extends string = string> {
  id: Id;
  parentProjectId?: Id | null;
}

interface ProjectAnalyzeCell {
  rowKey: string;
  columnKey?: string | null;
  current: {
    net: number;
    count: number;
    unpricedCount: number;
    suggestedNet?: number;
  };
}

/**
 * Rolls up leaf `expense.analyze` `(project, column)` cells through WBS
 * `parentProjectId` ancestors, and precomputes each project's descendant IDs
 * so clicking a parent row inspects the entire subtree cleanly.
 */
export function rollupProjectMatrixCells<Id extends string = string>(input: {
  projects: readonly ProjectMatrixNode<Id>[];
  cells: readonly ProjectAnalyzeCell[];
}) {
  const projectById = new Map<string, ProjectMatrixNode<Id>>(
    input.projects.map((p) => [p.id, p]),
  );
  const childrenByParent = new Map<Id, Id[]>();
  for (const project of input.projects) {
    const parentId = project.parentProjectId;
    if (parentId && projectById.has(parentId) && parentId !== project.id) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(project.id);
      childrenByParent.set(parentId, list);
    }
  }

  const collectSubtreeIds = (rootId: Id): Id[] => {
    const visited = new Set<Id>();
    const stack: Id[] = [rootId];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || visited.has(current)) continue;
      visited.add(current);
      const children = childrenByParent.get(current);
      if (children) {
        for (const childId of children) {
          if (!visited.has(childId)) stack.push(childId);
        }
      }
    }
    return [...visited];
  };

  const subtreeIdsByProject = new Map<Id, Id[]>();
  for (const project of input.projects) {
    subtreeIdsByProject.set(project.id, collectSubtreeIds(project.id));
  }

  const projectTotals = new Map<string, SpendCellMetric>();
  const columnTotals = new Map<string, SpendCellMetric>();
  const splitsByProject = new Map<string, Map<string, SpendCellMetric>>();
  let grandTotalCents = 0;

  for (const cell of input.cells) {
    if (!projectById.has(cell.rowKey)) continue;
    const colKey = cell.columnKey ?? UNASSIGNED_COLUMN_KEY;
    const delta: SpendCellMetric = {
      netCents: Math.round(cell.current.net * 100),
      count: cell.current.count,
      unpricedCount: cell.current.unpricedCount,
      suggestedCents:
        cell.current.suggestedNet === undefined
          ? undefined
          : Math.round(cell.current.suggestedNet * 100),
    };

    grandTotalCents += delta.netCents;
    addMetric(columnTotals, colKey, delta, mergeSpendCellMetric);
    accumulateMatrixAncestors({
      startId: cell.rowKey,
      colKey,
      delta,
      hasNode: (id) => projectById.has(id),
      parentOf: (id) => projectById.get(id)?.parentProjectId,
      rowTotals: projectTotals,
      splitsByRow: splitsByProject,
      merge: mergeSpendCellMetric,
    });
  }

  let maxAbsCellCents = 0;
  for (const splits of splitsByProject.values()) {
    for (const metric of splits.values()) {
      const abs = Math.abs(metric.netCents);
      if (abs > maxAbsCellCents) maxAbsCellCents = abs;
    }
  }

  return {
    projectTotals,
    columnTotals,
    splitsByProject,
    subtreeIdsByProject,
    maxAbsCellCents,
    grandTotalCents,
  };
}
