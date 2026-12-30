/**
 * `entity_read.list_actionable` — the computed "what can I actually do" read.
 *
 * Partitions open, top-level tasks into:
 *   - `next`: unblocked `not_started` / `in_progress` tasks
 *   - `later`: unblocked `later` tasks
 *   - `blocked`: tasks with one or more blocked reasons (manual status, open
 *     task dependencies, or open dependencies on the task's effective project
 *     or its non-done live ancestors — see `actionability.ts` for bounded graph
 *     traversal and why-chain construction)
 *
 * Subtask rows (`parentTaskId` set) are excluded from both `actionable` and
 * `blocked` — a checklist item is represented via its parent, not
 * independently, though a why-chain can walk through one if an edge targets it.
 * The graph read follows outgoing live blocker edges from matching tasks and
 * their effective projects, and the full Task read hydrates only matches.
 */
import type { TaskFilters } from "@cubby/schemas/project";
import {
  type RawActionableTaskOut,
  type RawActionableTasksOut,
  type RawBlockedTaskOut,
  rawTaskOut,
} from "@cubby/schemas/work-raw-read";

import { effectiveTaskDueDate } from "~/lib/task-dates";
import type { Database } from "~/server/db";
import { listAll } from "~/server/generic/list/repo/list-all";

import { loadTaskDependencyGraph } from "./actionability";
import { taskScaffold } from "./lookup";

/**
 * `next` order: effective due date ascending (nulls last, which places overdue
 * dates first), then `in_progress` before `not_started`, then name ascending.
 */
function compareNext(a: RawActionableTaskOut, b: RawActionableTaskOut): number {
  const aDue = effectiveTaskDueDate(a);
  const bDue = effectiveTaskDueDate(b);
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

  next.sort(compareNext);
  later.sort(compareLater);
  blocked.sort(compareBlocked);

  return { next, later, blocked };
}
