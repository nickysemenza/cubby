import { dateRangeFromDates } from "@cubby/schemas/date-range";
/**
 * The bounded work projection for Today's first decision. It shares the
 * recursive blocked-task CTE used by `task.summary`, but only returns the
 * four highest-priority ready tasks rather than hydrating the entire
 * actionable graph (including relationship and why-chain display fields).
 */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { TaskTodayBriefingOut } from "@cubby/schemas/project";
import { taskStatusSchema } from "@cubby/schemas/task-fields";
import { sql } from "drizzle-orm";

import { openTaskBlockingCtes } from "~/domains/task/server/repo/blocking-sql";
import { completeTaskCommand } from "~/domains/task/server/repo/briefing-commands";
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

type BriefingRow = {
  nextCount: number;
  laterCount: number;
  blockedCount: number;
  overdueCount: number;
  dueThisWeekCount: number;
  rank: number | null;
  id: string | null;
  name: string | null;
  status: "not_started" | "in_progress" | null;
  dueDate: string | null;
  dueEndDate: string | null;
  projectId: string | null;
  projectName: string | null;
  projectEmoji: string | null;
};

export async function getTaskTodayBriefing(
  db: Database,
): Promise<TaskTodayBriefingOut> {
  const today = householdLocalDate();
  const weekOut = householdDaysFromNow(7);
  const result = await getDb(db).execute<BriefingRow>(sql`
    ${openTaskBlockingCtes}, briefing_tasks AS (
      SELECT
        t."shortcode" AS "id",
        t."name",
        t."status",
        t."dueDate",
        t."dueEndDate",
        live_project."shortcode" AS "projectId",
        live_project."name" AS "projectName",
        live_project."emoji" AS "projectEmoji",
        bt."id" IS NOT NULL AS "isBlocked"
      FROM "Task" t
      LEFT JOIN blocked_tasks bt ON bt."id" = t."id"
      LEFT JOIN "Project" live_project
        ON live_project."id" = t."projectId"
       AND ${notDeleted("live_project")}
      WHERE ${notDeleted("t")}
        AND t."status" <> ${doneTask}
        AND t."parentTaskId" IS NULL
    ), summary AS (
      SELECT
        COUNT(*) FILTER (
          WHERE NOT "isBlocked" AND "status" IN (${notStartedTask}, ${inProgressTask})
        )::int AS "nextCount",
        COUNT(*) FILTER (
          WHERE NOT "isBlocked" AND "status" = ${laterTask}
        )::int AS "laterCount",
        COUNT(*) FILTER (WHERE "isBlocked")::int AS "blockedCount",
        COUNT(*) FILTER (
          WHERE ${effectiveTaskDueDateSql("briefing_tasks")} < ${today}
        )::int AS "overdueCount",
        COUNT(*) FILTER (
          WHERE ${effectiveTaskDueDateSql("briefing_tasks")} >= ${today}
            AND ${effectiveTaskDueDateSql("briefing_tasks")} <= ${weekOut}
        )::int AS "dueThisWeekCount"
      FROM briefing_tasks
    ), ranked_next AS (
      SELECT
        "id", "name", "status", "dueDate", "dueEndDate", "projectId", "projectName", "projectEmoji",
        ROW_NUMBER() OVER (
          ORDER BY
            CASE
              WHEN ${effectiveTaskDueDateSql("briefing_tasks")} < ${today} THEN 0
              ELSE 1
            END,
            ${effectiveTaskDueDateSql("briefing_tasks")} ASC NULLS LAST,
            CASE WHEN "status" = ${inProgressTask} THEN 0 ELSE 1 END,
            "name" ASC
        ) AS "rank"
      FROM briefing_tasks
      WHERE NOT "isBlocked"
        AND "status" IN (${notStartedTask}, ${inProgressTask})
    )
    SELECT
      summary."nextCount",
      summary."laterCount",
      summary."blockedCount",
      summary."overdueCount",
      summary."dueThisWeekCount",
      ranked_next."rank",
      ranked_next."id",
      ranked_next."name",
      ranked_next."status",
      ranked_next."dueDate",
      ranked_next."dueEndDate",
      ranked_next."projectId",
      ranked_next."projectName",
      ranked_next."projectEmoji"
    FROM summary
    LEFT JOIN ranked_next ON ranked_next."rank" <= 4
    ORDER BY ranked_next."rank" ASC NULLS LAST
  `);

  const first = result.rows[0];
  return {
    next: result.rows.flatMap((row) => {
      if (!row.id || !row.name || !row.status) return [];
      const id = parseShortcodeFor("task", row.id);
      return [
        {
          id,
          name: row.name,
          status: row.status,
          due: dateRangeFromDates(row.dueDate, row.dueEndDate),
          projectId: row.projectId
            ? parseShortcodeFor("project", row.projectId)
            : null,
          projectName: row.projectName,
          projectEmoji: row.projectEmoji,
          commands: [completeTaskCommand(id)],
        },
      ];
    }),
    nextCount: Number(first?.nextCount ?? 0),
    laterCount: Number(first?.laterCount ?? 0),
    blockedCount: Number(first?.blockedCount ?? 0),
    overdueCount: Number(first?.overdueCount ?? 0),
    dueThisWeekCount: Number(first?.dueThisWeekCount ?? 0),
  };
}
