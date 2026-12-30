import { taskCompletionSchema, taskStatusSchema } from "@cubby/schemas/project";
import { rawTaskListItemOut } from "@cubby/schemas/work-raw-read";
import { isNull, sql } from "drizzle-orm";

import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { taskRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.task.gen";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { task } from "~/server/db/schema";
import {
  dependencyReads,
  galleryReads,
  inheritedReads,
  namedReferences,
} from "~/server/generic/list/repo/declared-reads";
import { listScaffold } from "~/server/generic/list/repo/list";

import { effectiveTaskDueDateSql } from "./helpers";
import { taskSearch } from "./search-read-task";
import { taskSubtaskCounts } from "./task-relations";

export const taskScaffold = listScaffold("task", task, {
  readSchema: taskRepositoryReadSchema,
  derived: {
    effectiveTrade: effectiveFieldSql("task", "trade"),
    // A task still inside its due window is not overdue.
    effectiveDueDate: effectiveTaskDueDateSql(),
    completion: sql`CASE WHEN ${task.status} = ${taskStatusSchema.enum.done}
      THEN ${taskCompletionSchema.enum.done}::text
      ELSE ${taskCompletionSchema.enum.open}::text END`,
    topLevel: isNull(task.parentTaskId),
  },
  scopes: { projectScope: () => projectScaffold },
  read: {
    search: taskSearch,
    media: true,
    references: namedReferences("task", rawTaskListItemOut),
    bindings: (bind) => [
      inheritedReads(bind, "task", rawTaskListItemOut),
      dependencyReads(bind, "task", rawTaskListItemOut),
      galleryReads(bind, rawTaskListItemOut),
      bind
        .batch(({ db, rows }) =>
          taskSubtaskCounts(
            db,
            rows.map((row) => row.id),
          ),
        )
        .fields(
          rawTaskListItemOut.pick({
            subtaskCount: true,
            doneSubtaskCount: true,
          }),
          (row, loaded) => ({
            subtaskCount: loaded.get(row.id)?.count ?? 0,
            doneSubtaskCount: loaded.get(row.id)?.doneCount ?? 0,
          }),
        ),
    ],
  },
});
