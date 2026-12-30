import { MAX_PROJECT_TREE_DEPTH } from "@cubby/schemas/project";
import { taskStatusSchema } from "@cubby/schemas/task-fields";
/**
 * Shared recursive membership for task reads that need to distinguish work
 * that is ready from work blocked manually, by another task, or by a project
 * dependency on any live ancestor. Keep this as one SQL source: summary and
 * Today must agree with `listActionableTasks` about what is blocked.
 */
import { sql } from "drizzle-orm";

import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const blockedTask = sqlEnumConstant(
  taskStatusSchema,
  taskStatusSchema.enum.blocked,
);
const doneTask = sqlEnumConstant(taskStatusSchema, taskStatusSchema.enum.done);

export const openTaskBlockingCtes = sql`
  WITH RECURSIVE project_ancestors AS (
    SELECT p."id" AS "projectId", p."id" AS "ancestorId", 0 AS depth
    FROM "Project" p
    WHERE ${notDeleted("p")}
    UNION ALL
    SELECT pa."projectId", parent."id", pa.depth + 1
    FROM project_ancestors pa
    JOIN "Project" current ON current."id" = pa."ancestorId"
    JOIN "Project" parent
      ON parent."id" = current."parentProjectId"
     AND ${notDeleted("parent")}
    WHERE pa.depth < ${MAX_PROJECT_TREE_DEPTH}
  ), blocked_tasks AS (
    SELECT t."id"
    FROM "Task" t
    WHERE ${notDeleted("t")} AND t."status" = ${blockedTask}
    UNION
    SELECT td."fromEntityId"
    FROM "EntityLink" td
    JOIN "Task" blocker
      ON td."kind" = 'taskDependency' AND ${notDeleted("td")}
     AND blocker."id" = td."toEntityId"
     AND ${notDeleted("blocker")}
     AND blocker."status" <> ${doneTask}
    UNION
    SELECT t."id"
    FROM "Task" t
    JOIN project_ancestors pa
      ON pa."projectId" = ${effectiveFieldSql("task", "projectId", "t")}
    JOIN "Project" owner
      ON owner."id" = pa."ancestorId"
     AND ${notDeleted("owner")}
     AND owner."status" <> ${doneTask}
    JOIN "EntityLink" pd
      ON pd."fromEntityId" = owner."id"
     AND pd."kind" = 'projectDependency' AND ${notDeleted("pd")}
    JOIN "Project" blocker
      ON blocker."id" = pd."toEntityId"
     AND ${notDeleted("blocker")}
     AND blocker."status" <> ${doneTask}
    WHERE ${notDeleted("t")}
  )
`;
