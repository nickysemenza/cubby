/**
 * `task.summary` — cheap counts for the /tasks summary strip, replacing a
 * full-history fetch. One recursive SQL statement computes all seven figures,
 * including the same manual/task/project-ancestor blocking semantics as
 * `listActionableTasks`, without hydrating task rows or why-chain display data.
 *
 * All top-level-only counts (`totalOpen`, `inbox`, `overdue`, `dueThisWeek`)
 * exclude subtasks (`parentTaskId IS NOT NULL`) — a checklist item is
 * represented via its parent everywhere else in this codebase (see
 * actionable.ts's doc comment), match that convention.
 */
import type { TaskSummaryOut } from "@cubby/schemas/project";
import { taskStatusSchema } from "@cubby/schemas/task-fields";
import { sql } from "drizzle-orm";

import { openTaskBlockingCtes } from "~/domains/task/server/repo/blocking-sql";
import { effectiveTaskDueDateSql } from "~/domains/task/server/repo/helpers";
import { householdDaysFromNow, householdLocalDate } from "~/lib/household-date";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const doneTask = sqlEnumConstant(taskStatusSchema, taskStatusSchema.enum.done);
const inProgressTask = sqlEnumConstant(
  taskStatusSchema,
  taskStatusSchema.enum.in_progress,
);
const laterTask = sqlEnumConstant(
  taskStatusSchema,
  taskStatusSchema.enum.later,
);
const notStartedTask = sqlEnumConstant(
  taskStatusSchema,
  taskStatusSchema.enum.not_started,
);

export async function getTaskSummary(db: Database): Promise<TaskSummaryOut> {
  const today = householdLocalDate();
  const weekOut = householdDaysFromNow(7);
  const result = await getDb(db).execute<{
    totalOpen: number;
    next: number;
    later: number;
    inbox: number;
    overdue: number;
    dueThisWeek: number;
    blocked: number;
  }>(sql`${openTaskBlockingCtes}
    SELECT
      COUNT(*)::int AS "totalOpen",
      COUNT(*) FILTER (
        WHERE bt."id" IS NULL AND t."status" IN (${notStartedTask}, ${inProgressTask})
      )::int AS "next",
      COUNT(*) FILTER (
        WHERE bt."id" IS NULL AND t."status" = ${laterTask}
      )::int AS "later",
      COUNT(*) FILTER (WHERE t."projectId" IS NULL)::int AS "inbox",
      COUNT(*) FILTER (
        WHERE ${effectiveTaskDueDateSql("t")} < ${today}
      )::int AS "overdue",
      COUNT(*) FILTER (
        WHERE ${effectiveTaskDueDateSql("t")} >= ${today}
          AND ${effectiveTaskDueDateSql("t")} <= ${weekOut}
      )::int AS "dueThisWeek",
      COUNT(*) FILTER (WHERE bt."id" IS NOT NULL)::int AS "blocked"
    FROM "Task" t
    LEFT JOIN blocked_tasks bt ON bt."id" = t."id"
    WHERE ${notDeleted("t")}
      AND t."status" <> ${doneTask}
      AND t."parentTaskId" IS NULL
  `);
  const row = result.rows[0];
  return {
    totalOpen: Number(row?.totalOpen ?? 0),
    next: Number(row?.next ?? 0),
    later: Number(row?.later ?? 0),
    inbox: Number(row?.inbox ?? 0),
    overdue: Number(row?.overdue ?? 0),
    dueThisWeek: Number(row?.dueThisWeek ?? 0),
    blocked: Number(row?.blocked ?? 0),
  };
}
