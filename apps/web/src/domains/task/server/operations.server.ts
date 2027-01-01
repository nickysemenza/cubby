import type { MaintenanceOccurrenceOut } from "@cubby/schemas/household-maintenance";
import { SYSTEM_USER_ID } from "@cubby/schemas/identifier-fields";
import type { ProjectShortcode } from "@cubby/schemas/identifiers";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";

import {
  requirePiSession,
  withPiEditLock,
} from "~/domains/member-pi/server/repo/session-store";
import {
  memberAssignmentOpen,
  verifyMemberSessionRun,
} from "~/domains/run/server/repo/member-session";
import { listActionableTasks } from "~/domains/task/server/repo/actionable";
import {
  correctMaintenanceOccurrence,
  recordMaintenanceOccurrence,
} from "~/domains/task/server/repo/maintenance-occurrence";
import { reorderTasks } from "~/domains/task/server/repo/reorder";
import { getTaskSummary } from "~/domains/task/server/repo/summary";
import { getMaintenanceHistory } from "~/domains/task/server/service/maintenance";
import { taskContract } from "~/domains/task/task.contract";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

const maintenanceMemberRequired = () =>
  createAppError("RUN_CONTROL_REFUSED", "Use the member's own session.");

async function withMaintenanceAuthority(
  { auth, db, actorContext: actor }: AuthenticatedOperationContext,
  projectId: ProjectShortcode,
  action: "record" | "correct",
  write: (database: Database) => Promise<MaintenanceOccurrenceOut>,
) {
  if (actor.userId !== auth.userId || actor.userId === SYSTEM_USER_ID)
    throw maintenanceMemberRequired();
  if (isDirectMember(actor)) return write(db);

  const { runId, agentId } = actor;
  if (!runId || actor.generation || actor.channel === "system")
    throw maintenanceMemberRequired();
  // Work Pi's dispatcher stamps the actor after authentication. A member's
  // approval or Undo keeps its original actor and adds the session Run.
  const member = isDirectMember({ ...actor, runId: null });
  const prefix = "member-pi:";
  const piSessionCode =
    action === "record" && !actor.oauthClientId && agentId?.startsWith(prefix)
      ? agentId.slice(prefix.length)
      : null;
  if (!member && !piSessionCode) throw maintenanceMemberRequired();

  return withPiEditLock(db, runId, null, async (transactionDb) => {
    await verifyMemberSessionRun(transactionDb, actor, runId);
    if (piSessionCode) {
      const session = await requirePiSession(
        transactionDb,
        actor,
        piSessionCode,
      );
      if (session.runId !== runId) throw maintenanceMemberRequired();
    }
    if (!(await memberAssignmentOpen(transactionDb, runId, projectId)))
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "This Project is no longer open in the member's session.",
      );
    return write(transactionDb);
  });
}

export const taskHandlers = implementOperationDomain(taskContract, {
  maintenanceHistory: (context, input) =>
    getMaintenanceHistory(context.db, input),
  recordMaintenanceOccurrence: (context, input) =>
    withMaintenanceAuthority(context, input.projectId, "record", (db) =>
      recordMaintenanceOccurrence(db, input, context.actorContext),
    ),
  correctMaintenanceOccurrence: (context, input) =>
    withMaintenanceAuthority(context, input.projectId, "correct", (db) =>
      correctMaintenanceOccurrence(db, input, context.actorContext),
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
