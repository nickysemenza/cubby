/** What a task means beyond its fields: a trade, a finish date, one level of subtasks. */
import { parseEntityId, type TaskId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import { validateLiveEffectiveTrades } from "~/domains/expense/server/repo/inheritance-validation";
import { householdLocalDate } from "~/lib/household-date";
import type { DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";
import { task } from "~/server/db/schema";
import type { WriteRules } from "~/server/entity-kernel/repo/repository";
import type { TreePolicy } from "~/server/entity-kernel/repo/tree-writes";
import { createAppError } from "~/server/errors/app-error";

type Status = typeof task.$inferSelect.status;

/** Finishing a task dates it today unless a date is given; reopening keeps the date. */
export function resolveUpdatedCompletedOn(
  next: Status | undefined,
  given: string | null | undefined,
  before: { status: Status } | null,
  today: string = householdLocalDate(),
): string | null | undefined {
  if (given !== undefined) return given;
  return next === "done" && before?.status !== "done" ? today : undefined;
}

export const resolveCreatedCompletedOn = (
  status: Status | undefined,
  given: string | null | undefined,
  today?: string,
) => resolveUpdatedCompletedOn(status, given, null, today);

const TRADE_SOURCES = [
  "trade",
  "parentTaskId",
  "projectId",
  "projectMode",
  "subjectProductId",
  "subjectProductMode",
] as const;

export const taskRules: WriteRules<typeof task.$inferSelect> = {
  stamp: (values, before) => ({
    completedOn: resolveUpdatedCompletedOn(
      values.status,
      values.completedOn,
      before,
    ),
  }),
  check: async (tx, id, values) => {
    if (!TRADE_SOURCES.some((key) => values[key] !== undefined)) return;
    const [row] = await tx
      .select({ trade: effectiveFieldSql<string | null>("task", "trade") })
      .from(task)
      .where(and(eq(task.id, parseEntityId("task", id)), notDeleted(task)));
    if (row?.trade == null)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Task needs a trade or an inherited trade source.",
      );
    // Subtasks and expenses that inherit from this task still need one too.
    await validateLiveEffectiveTrades(tx, {
      kind: "task",
      ids: [parseEntityId("task", id)],
    });
  },
};

export const taskTree: TreePolicy = {
  cycle: "SELF_DEPENDENCY",
  oneLevel: {
    parentIsChild: "TASK_PARENT_IS_SUBTASK",
    hasChildren: "TASK_HAS_SUBTASKS",
  },
  keepInheritedOnDetach: true,
};

/** Subtasks are checklist items of their parent, so they are deleted with it. */
export const withSubtasks = async (
  tx: DrizzleTransaction,
  ids: TaskId[],
): Promise<TaskId[]> => {
  const subtasks = await tx
    .select({ id: task.id })
    .from(task)
    .where(and(inArray(task.parentTaskId, ids), notDeleted(task)));
  return [...new Set([...ids, ...subtasks.map(({ id }) => id)])];
};
