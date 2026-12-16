import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { taskCompletionSchema, taskStatusSchema } from "@cubby/schemas/project";
import { rawTaskListItemOut } from "@cubby/schemas/work-raw-read";
import { inArray, isNull, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { effectiveTaskDueDateSql } from "~/domains/task/server/repo/helpers";
import { taskSearch } from "~/domains/task/server/repo/search-read-task";
import { hydrateTaskInheritanceRows } from "~/domains/task/server/repo/task-project-inheritance";
import {
  taskDependencyIds,
  taskSubtaskCounts,
} from "~/domains/task/server/repo/task-relations";
import { taskRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.task.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import {
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { relations } from "~/server/db/helpers/relations";
import {
  brandJoinShortcode,
  mapImages,
  resolveLiveJoinName,
  resolveLiveJoinShortcode,
} from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import { task } from "~/server/db/schema";
import { listScaffold } from "~/server/generic/list/repo/list";

// The inheritance and edge readers take a Database; a record read inside a
// write sees the transaction's rows.
const readDatabase = (db: Database | DrizzleTransaction): Database =>
  isTransaction(db) ? databaseForTransaction(db) : db;

// The effective project, subject product and assignee compile from their
// declared `via` paths through the inherited references.
export const taskScaffold = listScaffold("task", task, {
  readSchema: taskRepositoryReadSchema,
  derived: {
    effectiveTrade: effectiveFieldSql("task", "trade"),
    // Effective due date — `dueEndDate ?? dueDate` — so a ranged task still
    // inside its window isn't treated as overdue, matching the board/stat
    // tiles. A task with both due columns null falls out of any window.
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
    bindings: (bind) => {
      const declared = relations.task.withProject.with;
      const related = bind.ids(
        async ({ db, ids }) =>
          new Map(
            (ids.length === 0
              ? []
              : await getRelationalDb(db).query.task.findMany({
                  where: {
                    RAW: (table: PgTable) =>
                      relationalSql(
                        table,
                        inArray(
                          task.id,
                          ids.map((id) => parseEntityId("task", id)),
                        ),
                      ),
                  },
                  columns: { id: true },
                  with: {
                    parentTask: declared.parentTask,
                    images: declared.images,
                  },
                })
            ).map((row) => [row.id, row]),
          ),
      );
      const inherited = bind.batch(
        async ({ db, rows }) =>
          new Map(
            (await hydrateTaskInheritanceRows(readDatabase(db), rows)).map(
              (row) => [row.id, row],
            ),
          ),
      );
      const dependencies = bind.batch(({ db, rows }) =>
        taskDependencyIds(
          readDatabase(db),
          rows.map((row) => row.id),
        ),
      );
      const subtasks = bind.batch(({ db, rows }) =>
        taskSubtaskCounts(
          readDatabase(db),
          rows.map((row) => row.id),
        ),
      );
      return [
        inherited.fields(
          rawTaskListItemOut.pick({
            assigneeId: true,
            assigneeName: true,
            projectId: true,
            projectName: true,
            subjectProductId: true,
            subjectProductName: true,
          }),
          (row, loaded) => {
            const value = loaded.get(row.id);
            if (!value) throw new Error("Task inheritance was not loaded");
            return {
              assigneeId: brandJoinShortcode(
                "ledgerParty",
                resolveLiveJoinShortcode(value.assignee ?? null),
              ),
              assigneeName: resolveLiveJoinName(value.assignee ?? null),
              projectId: brandJoinShortcode(
                "project",
                resolveLiveJoinShortcode(value.project ?? null),
              ),
              projectName: resolveLiveJoinName(value.project ?? null),
              subjectProductId: brandJoinShortcode(
                "product",
                resolveLiveJoinShortcode(value.subjectProduct ?? null),
              ),
              subjectProductName: resolveLiveJoinName(
                value.subjectProduct ?? null,
              ),
            };
          },
        ),
        related.fields(
          rawTaskListItemOut.pick({ parentTaskId: true, parentTaskName: true }),
          (row, loaded) => {
            const parent = loaded.get(row.id)?.parentTask ?? null;
            return {
              parentTaskId: parent
                ? parseShortcodeFor("task", parent.shortcode)
                : null,
              parentTaskName: resolveLiveJoinName(parent),
            };
          },
        ),
        inherited.fields(
          rawTaskListItemOut.pick({ trade: true, fieldResolutions: true }),
          (row, loaded) => {
            const value = loaded.get(row.id);
            if (!value) throw new Error("Task field resolution was not loaded");
            return {
              trade: value.trade,
              fieldResolutions: value.fieldResolutions,
            };
          },
        ),
        dependencies.fields(
          rawTaskListItemOut.pick({
            blockedByIds: true,
            blockingIds: true,
          }),
          (row, loaded) => ({
            blockedByIds: loaded.blockedBy.get(row.id) ?? [],
            blockingIds: loaded.blocking.get(row.id) ?? [],
          }),
        ),
        subtasks.fields(
          rawTaskListItemOut.pick({
            subtaskCount: true,
            doneSubtaskCount: true,
          }),
          (row, loaded) => ({
            subtaskCount: loaded.get(row.id)?.count ?? 0,
            doneSubtaskCount: loaded.get(row.id)?.doneCount ?? 0,
          }),
        ),
        related.fields(
          rawTaskListItemOut.pick({ images: true }),
          (row, loaded) => ({
            images: mapImages(loaded.get(row.id)?.images ?? []),
          }),
        ),
      ];
    },
  },
});
