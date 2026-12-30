import { sql } from "drizzle-orm";

import { taskDueDatePrecedence } from "~/lib/task-dates";
import { task } from "~/server/db/retained-tables";

/** SQL counterpart of `effectiveTaskDueDate` for repository predicates. */

// Without an alias, column objects let relational queries rewrite the table alias.
export const effectiveTaskDueDateSql = (alias?: string) => {
  const columns = { end: task.dueEndDate, start: task.dueDate } as const;
  return sql`coalesce(${sql.join(
    taskDueDatePrecedence.map((key) =>
      alias
        ? sql`${sql.identifier(alias)}.${sql.identifier(columns[key].name)}`
        : sql`${columns[key]}`,
    ),
    sql`, `,
  )})`;
};
