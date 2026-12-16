/**
 * `entity_read.list_actionable` — the computed "what can I actually do" read.
 *
 * A live (non-deleted), non-`done` task is blocked when ANY of:
 *   (a) its own status is `blocked` (manual flag)                — kind "manual"
 *   (b) it has an open `taskDependency` edge to a live, non-done
 *       blocker task                                             — kind "task"
 *   (c) its `projectId`, or ANY live ancestor of that project
 *       (walking `parentProjectId` up, arbitrary depth), has an
 *       open `projectDependency` edge to a live, non-done blocker
 *       project                                                  — kind "project"
 *
 * (c) only considers an ancestor's OWN blocked-by edges while that ancestor
 * is itself live and non-done — a `done` intermediate ancestor doesn't
 * propagate its edges (a finished phase can't still be "blocking" its own
 * sub-projects), but the walk continues past it to check further-up
 * ancestors. Reuses `projectsById` (live, non-done) as the membership test
 * for "does this candidate project's own edges count", and the parent map
 * for walking the hierarchy.
 *
 * Actionable = live, status in {not_started, in_progress, later}, zero
 * blocked reasons — partitioned into `next` (not_started/in_progress) and
 * `later` (later) rather than one array with an `isLater` flag, since
 * Next/Later render as distinct UI sections. Every blocked reason
 * (task/project kind) carries a transitive "why" chain: starting at the
 * nearest blocker, follow the FIRST open edge at each hop (one
 * representative path, not all paths), switching from task nodes to project
 * nodes when a task's own blockage comes from its project's (or an ancestor
 * project's) edge — the chain itself never includes the ancestor hops, only
 * the blocker side. Depth-capped and cycle-guarded (cross-pair cycles are
 * possible even though a single entity can't be blocked by itself — see
 * `replaceDependencyEdges`'s SELF_DEPENDENCY guard).
 *
 * Ordering: `next` sorts overdue-first (effective due date `dueEndDate ??
 * dueDate` before today), then effective due date ascending (nulls last),
 * then `in_progress` before `not_started`, then name ascending. `later`
 * sorts by due date ascending (nulls last, using the plain `dueDate` — a
 * someday item's range is less meaningful than a committed task's), then
 * `updatedAt` descending. `blocked` sorts by effective due date ascending
 * (nulls last), then name ascending.
 *
 * The graph reads follow outgoing live blocker edges from the matching
 * tasks and their effective projects. The full Task read hydrates only
 * matches for presentation.
 *
 * Subtask rows (`parentTaskId` set) are excluded from both `actionable` and
 * `blocked` — a checklist item is represented via its parent, not
 * independently. A why-chain can walk through one if an edge points at it.
 */
import type { TaskFilters } from "@cubby/schemas/project";
import {
  type RawActionableTaskOut,
  type RawActionableTasksOut,
  type RawBlockedTaskOut,
  rawTaskOut,
} from "@cubby/schemas/work-raw-read";

import { loadTaskDependencyGraph } from "~/domains/task/server/repo/actionability";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { householdLocalDate } from "~/lib/household-date";
import { effectiveTaskDueDate } from "~/lib/task-dates";
import type { Database } from "~/server/db";
import { listAll } from "~/server/generic/list/repo/list-all";

/**
 * `next` order: overdue (effective due date before `today`) first, then
 * effective due date ascending (nulls last), then `in_progress` before
 * `not_started`, then name ascending.
 */
function compareNext(
  a: RawActionableTaskOut,
  b: RawActionableTaskOut,
  today: string,
): number {
  const aDue = effectiveTaskDueDate(a);
  const bDue = effectiveTaskDueDate(b);
  const aOverdue = aDue != null && aDue < today;
  const bOverdue = bDue != null && bDue < today;
  if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
  if (aDue !== bDue) {
    if (aDue == null) return 1;
    if (bDue == null) return -1;
    return aDue.localeCompare(bDue);
  }
  if (a.status !== b.status) {
    return a.status === "in_progress" ? -1 : 1;
  }
  return a.name.localeCompare(b.name);
}

/**
 * `later` order: plain due date ascending (nulls last — someday items'
 * ranges are less meaningful than a committed task's, so this uses `dueDate`
 * rather than the effective/range date), then `updatedAt` descending.
 */
function compareLater(
  a: RawActionableTaskOut,
  b: RawActionableTaskOut,
): number {
  const aStart = a.due?.start ?? null;
  const bStart = b.due?.start ?? null;
  if (aStart !== bStart) {
    if (aStart === null) return 1;
    if (bStart === null) return -1;
    return aStart.localeCompare(bStart);
  }
  return b.updatedAt.getTime() - a.updatedAt.getTime();
}

/** `blocked` order: effective due date ascending (nulls last), then name ascending. */
function compareBlocked(a: RawBlockedTaskOut, b: RawBlockedTaskOut): number {
  const aDue = effectiveTaskDueDate(a.task);
  const bDue = effectiveTaskDueDate(b.task);
  if (aDue !== bDue) {
    if (aDue == null) return 1;
    if (bDue == null) return -1;
    return aDue.localeCompare(bDue);
  }
  return a.task.name.localeCompare(b.task.name);
}

export async function listActionableTasks(
  db: Database,
  filters: TaskFilters = {},
): Promise<RawActionableTasksOut> {
  // Membership is delegated to the ordinary list predicate. The actionable
  // renderer loads only matching rows and the reachable blocker graph.
  const matching = await listAll((pagination) =>
    taskScaffold.read(db, {
      filters: { ...filters, completion: "open", topLevelOnly: true },
      sorts: [],
      pagination,
      includeCount: false,
      projection: ["id"],
    }),
  );
  const matchingShortcodes = new Set<string>(
    matching.data.map((row) => row.id),
  );
  if (matchingShortcodes.size === 0) {
    return { next: [], later: [], blocked: [] };
  }

  const shortcodes = [...matchingShortcodes];
  const [{ tasks, blockedReasonsFor }, details] = await Promise.all([
    loadTaskDependencyGraph(db, shortcodes),
    taskScaffold.get(db, shortcodes),
  ]);
  const recordByCode = new Map(
    details.data.map((row) => {
      const record = rawTaskOut.parse(row);
      return [String(record.id), record] as const;
    }),
  );

  const next: RawActionableTaskOut[] = [];
  const later: RawActionableTaskOut[] = [];
  const blocked: RawBlockedTaskOut[] = [];
  const today = householdLocalDate();

  for (const row of tasks) {
    // Checklist items are represented via their parent, not surfaced as
    // independent actionable/blocked rows (they can still appear inside a
    // why-chain through the shared blocker resolver).
    if (row.parentTaskId) continue;
    const taskOutRow = recordByCode.get(row.shortcode);
    if (!taskOutRow) continue;

    const reasons = blockedReasonsFor(row);

    if (reasons.length === 0) {
      if (row.status === "later") {
        later.push(taskOutRow);
      } else {
        next.push(taskOutRow);
      }
    } else {
      blocked.push({ task: taskOutRow, reasons });
    }
  }

  next.sort((a, b) => compareNext(a, b, today));
  later.sort(compareLater);
  blocked.sort(compareBlocked);

  return { next, later, blocked };
}
