import { SYSTEM_USER_ID } from "@cubby/schemas/identifier-fields";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";

import { listActionableTasks } from "~/domains/task/server/repo/actionable";
import {
  correctMaintenanceOccurrence,
  findMaintenanceReceipt,
  recordMaintenanceOccurrence,
  undoMaintenanceOccurrence,
} from "~/domains/task/server/repo/maintenance-occurrence";
import { reorderTasks } from "~/domains/task/server/repo/reorder";
import { getTaskSummary } from "~/domains/task/server/repo/summary";
import { getMaintenanceHistory } from "~/domains/task/server/service/maintenance";
import { taskContract } from "~/domains/task/task.contract";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

function maintenanceMember({
  auth,
  actorContext: actor,
}: AuthenticatedOperationContext) {
  return (
    actor.userId === auth.userId &&
    actor.userId !== SYSTEM_USER_ID &&
    isDirectMember(actor)
  );
}

function requireMaintenanceMember(context: AuthenticatedOperationContext) {
  if (!maintenanceMember(context))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Use the member's own session.",
    );
  return context.actorContext;
}

export const taskHandlers = implementOperationDomain(taskContract, {
  maintenanceHistory: (context, input) =>
    getMaintenanceHistory(context.db, input),
  recordMaintenanceOccurrence: (context, input) =>
    recordMaintenanceOccurrence(
      context.db,
      input,
      requireMaintenanceMember(context),
    ),
  correctMaintenanceOccurrence: (context, input) =>
    correctMaintenanceOccurrence(
      context.db,
      input,
      requireMaintenanceMember(context),
    ),
  maintenanceUndoAvailable: async (context, { taskId }) =>
    maintenanceMember(context) &&
    (await findMaintenanceReceipt(context.db, taskId, { liveOnly: true })) !==
      null,
  undoMaintenanceOccurrence: (context, { taskId }) =>
    undoMaintenanceOccurrence(
      context.db,
      taskId,
      requireMaintenanceMember(context),
    ),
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
  summary: (context) => getTaskSummary(context.db),
  /**
   * `task.bulkReorder` stays bespoke — it is positional, not a field patch, so
   * it is in no `capabilities.bulkUpdate` field mask. It enrolls source intent
   * inside its own transaction, like the kernel's scalar bulk updates.
   */
  bulkReorder: async (context, input) => {
    const items = await withTransactionDatabase(
      context.db,
      async (transactionDb) => {
        const result = await reorderTasks(
          transactionDb,
          input,
          context.actorContext,
        );
        await recordChange(transactionDb, {
          kind: "source",
          categories: ["task"],
        });
        return result;
      },
    );
    return {
      sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      items: await readPublicEntityRows({
        db: context.db,
        entity: "task",
        projection: "detail",
        rows: items,
      }),
    };
  },
});
