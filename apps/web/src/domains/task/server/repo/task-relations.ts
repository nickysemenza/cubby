import type { TaskId } from "@cubby/schemas/identifiers";
import { and, count, inArray, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { task } from "~/server/db/schema";

/**
 * Live subtask counts (total + done) for a set of parent task ids — one
 * grouped query, batched like dependency and project rollups (never one query
 * per parent). Counts ALL live subtasks
 * including done ones, so callers whose row source already excludes done
 * tasks (e.g. actionable.ts's open-task fetch) still get the right totals.
 */
export async function taskSubtaskCounts(
  db: Database | DrizzleTransaction,
  parentIds: readonly TaskId[],
): Promise<Map<TaskId, { count: number; doneCount: number }>> {
  const out = new Map<TaskId, { count: number; doneCount: number }>();
  if (parentIds.length === 0) return out;

  const rows = await unwrapDb(db)
    .select({
      parentTaskId: sql<TaskId>`${task.parentTaskId}`,
      count: count(),
      doneCount: sql<number>`count(*) filter (where ${task.status} = ${"done"})::int`,
    })
    .from(task)
    .where(and(inArray(task.parentTaskId, [...parentIds]), notDeleted(task)))
    .groupBy(task.parentTaskId);

  for (const row of rows) {
    out.set(row.parentTaskId, { count: row.count, doneCount: row.doneCount });
  }
  return out;
}
