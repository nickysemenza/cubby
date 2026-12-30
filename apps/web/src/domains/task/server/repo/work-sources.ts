import { and, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { effectiveTaskDueDateSql } from "~/domains/task/server/repo/helpers";
import { householdLocalDate } from "~/lib/household-date";
import { notDeleted } from "~/server/db/helpers/predicates";
import { task } from "~/server/db/schema";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

const due = effectiveTaskDueDateSql();

export const overdueTaskWorkSource = recordWorkSource({
  id: "task-overdue",
  entity: "task",
  family: "execution",
  executor: "human",
  inputLabel: "Overdue tasks",
  reason:
    "Review the missed date and complete, reschedule or unblock the task.",
  read: () => {
    const today = householdLocalDate();
    return {
      from: task,
      eligible: and(
        notDeleted(task),
        isNull(task.parentTaskId),
        inArray(task.status, ["not_started", "in_progress", "blocked"]),
        or(isNull(task.dueDate), lt(task.dueDate, today)),
        lt(due, today),
      ),
      columns: {
        id: sql`${task.shortcode}`,
        name: sql`${task.name}`,
        date: due,
        shared: true,
      },
    };
  },
});
