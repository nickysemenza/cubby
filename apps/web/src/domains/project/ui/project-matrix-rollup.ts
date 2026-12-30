import { addSuggested } from "~/domains/expense/ui/suggested-spend";

export const UNASSIGNED_COLUMN_KEY = "__unassigned__";

export interface ProjectMatrixMetric {
  netCents: number;
  count: number;
  unpricedCount: number;
  /** The part of `netCents` whose category is only an AI suggestion. */
  suggestedCents?: number;
}

export interface ProjectMatrixNode<Id extends string = string> {
  id: Id;
  parentProjectId?: Id | null;
}

export interface ProjectAnalyzeCell {
  rowKey: string;
  columnKey?: string | null;
  current: {
    net: number;
    count: number;
    unpricedCount: number;
    suggestedNet?: number;
  };
}

function addMetric(
  target: Map<string, ProjectMatrixMetric>,
  key: string,
  delta: ProjectMatrixMetric,
) {
  const existing = target.get(key);
  if (existing) {
    existing.netCents += delta.netCents;
    existing.count += delta.count;
    existing.unpricedCount += delta.unpricedCount;
    existing.suggestedCents = addSuggested(
      existing.suggestedCents,
      delta.suggestedCents,
    );
  } else {
    target.set(key, { ...delta });
  }
}

function addNestedMetric(
  outer: Map<string, Map<string, ProjectMatrixMetric>>,
  outerKey: string,
  innerKey: string,
  delta: ProjectMatrixMetric,
) {
  let inner = outer.get(outerKey);
  if (!inner) {
    inner = new Map();
    outer.set(outerKey, inner);
  }
  addMetric(inner, innerKey, delta);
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

  const projectTotals = new Map<string, ProjectMatrixMetric>();
  const columnTotals = new Map<string, ProjectMatrixMetric>();
  const splitsByProject = new Map<string, Map<string, ProjectMatrixMetric>>();
  let grandTotalCents = 0;

  for (const cell of input.cells) {
    if (!projectById.has(cell.rowKey)) continue;
    const colKey = cell.columnKey ?? UNASSIGNED_COLUMN_KEY;
    const delta: ProjectMatrixMetric = {
      netCents: Math.round(cell.current.net * 100),
      count: cell.current.count,
      unpricedCount: cell.current.unpricedCount,
      suggestedCents:
        cell.current.suggestedNet === undefined
          ? undefined
          : Math.round(cell.current.suggestedNet * 100),
    };

    grandTotalCents += delta.netCents;
    addMetric(columnTotals, colKey, delta);

    const seen = new Set<string>();
    let cursor: string | null | undefined = cell.rowKey;
    while (cursor && projectById.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      addMetric(projectTotals, cursor, delta);
      addNestedMetric(splitsByProject, cursor, colKey, delta);
      cursor = projectById.get(cursor)?.parentProjectId;
    }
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
