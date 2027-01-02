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
import { type SQL, sql } from "drizzle-orm";

import { effectiveTaskDueDateSql } from "~/domains/task/server/repo/helpers";
import { householdDaysFromNow, householdLocalDate } from "~/lib/household-date";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { openTaskBlockingCtes } from "./blocking-sql";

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

export function openTaskRollupCountsSql(options: {
  tableAlias: string;
  statusExpr: SQL;
  isBlockedExpr: SQL;
  notBlockedExpr: SQL;
  today: string;
  weekOut: string;
  aliasSuffix?: string;
}): SQL {
  const {
    tableAlias,
    statusExpr,
    isBlockedExpr,
    notBlockedExpr,
    today,
    weekOut,
    aliasSuffix = "",
  } = options;
  const dueDate = effectiveTaskDueDateSql(tableAlias);
  return sql`
    COUNT(*) FILTER (
      WHERE ${notBlockedExpr} AND ${statusExpr} IN (${notStartedTask}, ${inProgressTask})
    )::int AS ${sql.identifier(`next${aliasSuffix}`)},
    COUNT(*) FILTER (
      WHERE ${notBlockedExpr} AND ${statusExpr} = ${laterTask}
    )::int AS ${sql.identifier(`later${aliasSuffix}`)},
    COUNT(*) FILTER (WHERE ${isBlockedExpr})::int AS ${sql.identifier(`blocked${aliasSuffix}`)},
    COUNT(*) FILTER (
      WHERE ${dueDate} < ${today}
    )::int AS ${sql.identifier(`overdue${aliasSuffix}`)},
    COUNT(*) FILTER (
      WHERE ${dueDate} >= ${today}
        AND ${dueDate} <= ${weekOut}
    )::int AS ${sql.identifier(`dueThisWeek${aliasSuffix}`)}
  `;
}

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
      COUNT(*) FILTER (WHERE t."projectId" IS NULL)::int AS "inbox",
      ${openTaskRollupCountsSql({
        tableAlias: "t",
        statusExpr: sql`t."status"`,
        isBlockedExpr: sql`bt."id" IS NOT NULL`,
        notBlockedExpr: sql`bt."id" IS NULL`,
        today,
        weekOut,
      })}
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
