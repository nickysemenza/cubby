import type { ActorContext } from "@cubby/schemas/context";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { taskBulkReorderInput } from "@cubby/schemas/project";
import type { z } from "zod";

import { listActionableTasks } from "~/domains/task/server/repo/actionable";
import { reorderTasks } from "~/domains/task/server/repo/crud";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { getTaskSummary } from "~/domains/task/server/repo/summary";
import { getTaskTimeline } from "~/domains/task/server/repo/timeline";
import { getMaintenanceHistory } from "~/domains/task/server/service/maintenance";
import { taskContract } from "~/domains/task/task.contract";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { recordChange } from "~/server/generic/changes/repo/change";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { listAll } from "~/server/generic/list/repo/list-all";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/**
 * `task.bulkReorder` stays bespoke — it is positional, not a field patch, so
 * it is in no `capabilities.bulkUpdate` field mask. It enrolls source intent
 * inside its own transaction, like the kernel's scalar bulk updates.
 */
type ReorderInput = z.output<typeof taskBulkReorderInput>;

export async function taskBulkReorderWorkflow(
  db: Database,
  input: ReorderInput,
  actorContext: ActorContext,
) {
  const items = await withTransactionDatabase(db, async (transactionDb) => {
    const result = await reorderTasks(
      transactionDb,
      taskBulkReorderInput.parse(input),
      actorContext,
    );
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["task"],
    });
    return result;
  });
  return {
    items,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  };
}

export const taskHandlers = implementOperationDomain(taskContract, {
  maintenanceHistory: (context, input) =>
    getMaintenanceHistory(context.db, input),
  listActionable: async (context, input) => {
    const result = await listActionableTasks(context.db, input ?? {});
    const rows = await readPublicEntityRows({
      db: context.db,
      entity: "task",
      projection: "detail",
      rows: [
        ...result.next,
        ...result.later,
        ...result.blocked.map((row) => row.task),
      ],
    });
    return {
      next: rows.slice(0, result.next.length),
      later: rows.slice(
        result.next.length,
        result.next.length + result.later.length,
      ),
      blocked: result.blocked.map((row, index) => ({
        ...row,
        task: rows[result.next.length + result.later.length + index]!,
      })),
    };
  },
  chartData: async (context, input) => {
    const result = (
      await listAll((pagination) =>
        taskScaffold.read(context.db, {
          filters: input,
          sorts: [{ orderBy: "createdAt", direction: "desc" }],
          pagination,
        }),
      )
    ).data;
    return readPublicEntityRows({
      db: context.db,
      entity: "task",
      projection: "detail",
      rows: result,
    });
  },
  summary: (context) => getTaskSummary(context.db),
  timeline: async (context, input) => {
    const result = await getTaskTimeline(context.db, input);
    return {
      ...result,
      tasks: await readPublicEntityRows({
        db: context.db,
        entity: "task",
        projection: "detail",
        rows: result.tasks,
      }),
    };
  },
  bulkReorder: async (context, input) => {
    const result = await taskBulkReorderWorkflow(
      context.db,
      input,
      context.actorContext,
    );
    return {
      ...result,
      items: await readPublicEntityRows({
        db: context.db,
        entity: "task",
        projection: "detail",
        rows: result.items,
      }),
    };
  },
});
