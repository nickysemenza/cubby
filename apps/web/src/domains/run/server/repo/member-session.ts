import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { workQueueGapViews } from "@cubby/schemas/work-queue";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  completeOperation,
  insertOperation,
} from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityIdentity, run, runOperation } from "~/server/db/schema";
import { resolveEntityIdentity } from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import {
  prepareQualityPublications,
  publishQualitySnapshots,
} from "~/server/generic/data-quality/repo/stored";

import { readRunCommands } from "./run-commands";
import { queueRunSummary } from "./run-summary-job";

const KIND = "member_session_assignment";
const operationId = (id: string) => `member-session:${id}`;

/** Verify an optional batch-provenance Member session Run belongs to this member. */
export async function verifyMemberSessionRun(
  db: Database,
  actor: ActorContext,
  runId: RunId,
): Promise<Date> {
  const [session] = await getDb(db)
    .select({ startedAt: run.startedAt, createdAt: run.createdAt })
    .from(run)
    .where(
      and(
        eq(run.id, runId),
        actor.runId ? eq(run.id, actor.runId) : undefined,
        eq(run.purpose, "member_session"),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
        notDeleted(run),
      ),
    )
    .limit(1);
  if (!session)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "This Member session is not available to this member.",
    );
  return session.startedAt ?? session.createdAt;
}

/** Start an optional lightweight Member session Run grouping records for batch provenance. */
export async function startMemberSession(
  db: Database,
  actor: ActorContext,
  records: string[],
) {
  if (
    actor.runId ||
    !records.length ||
    new Set(records).size !== records.length
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Select each record once from a member session.",
    );
  const missing = () =>
    createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "A selected record was not found or changed. Refresh the queue.",
    );
  const targets: {
    result: { record: string; entityId: string; entityKind: string };
    operationId: string;
    inputFingerprint: string;
  }[] = [];
  for (const id of records) {
    const record = await resolveEntityIdentity(db, id);
    if (record.state !== "live" || record.shortcode !== id) throw missing();
    targets.push({
      result: { record: id, entityId: record.id, entityKind: record.kind },
      operationId: operationId(id),
      inputFingerprint: await sha256Hex(id),
    });
  }
  return withTransactionDatabase(db, async (tx) => {
    const q = getDb(tx);
    const live = await q
      .select({ id: entityIdentity.id })
      .from(entityIdentity)
      .where(
        and(
          inArray(
            entityIdentity.id,
            targets.map(({ result }) => result.entityId),
          ),
          notDeleted(entityIdentity),
          isNull(entityIdentity.mergedIntoId),
        ),
      );
    if (live.length !== targets.length) throw missing();
    const runId = await ensureRun(tx, actor, {
      purpose: "member_session",
      trigger: "manual",
      execution: false,
    });
    const [created] = await q
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, runId));
    if (!created) throw new Error("Member session Run was not created");
    await insertOperation(
      q,
      targets.map(({ operationId, inputFingerprint, result }) => ({
        runId,
        operationId,
        kind: KIND,
        inputFingerprint,
        result,
      })),
    );
    return {
      run: runShortcode.parse(created.shortcode),
      records,
    };
  });
}

/** Recheck the selected record at dispatch. Other records can keep a Run
 * alive after this assignment is complete. */
export async function memberAssignmentOpen(
  db: Database,
  runId: RunId,
  record: string,
) {
  const [open] = await getDb(db)
    .select({ id: runOperation.id })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, runId),
        eq(run.purpose, "member_session"),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        notDeleted(run),
        eq(runOperation.kind, KIND),
        eq(runOperation.operationId, operationId(record)),
        eq(runOperation.state, "started"),
      ),
    )
    .limit(1);
  return !!open;
}

/** Complete a grouped record once its gap has cleared. */
export async function completeMemberSessionAssignment(
  db: Database,
  actor: ActorContext,
  code: string,
  record: string,
  work: (source: Database, id: string) => Promise<boolean>,
) {
  const requireAssignment = async (source: Database) => {
    const [assignment] = await getDb(source)
      .select({
        runId: run.id,
        result: runOperation.result,
      })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          eq(run.shortcode, code),
          eq(run.purpose, "member_session"),
          eq(run.status, "running"),
          eq(run.actorUserId, actor.userId),
          isNull(run.retiredAt),
          notDeleted(run),
          eq(runOperation.kind, KIND),
          eq(runOperation.operationId, operationId(record)),
          eq(runOperation.state, "started"),
        ),
      )
      .limit(1);
    if (!assignment)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The record is not open in this Member session. Refresh the session.",
      );
    return assignment;
  };
  const current = await requireAssignment(db);
  const target = z
    .object({ entityId: z.uuid(), entityKind: z.string() })
    .parse(current.result);
  const remaining = await work(db, record);
  if (remaining)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Completion requires no remaining Agent work on this record.",
    );
  return withTransactionDatabase(db, async (tx) => {
    const q = getDb(tx);
    // Serialize completion with Pi writes and other assignments finishing
    // concurrently. Only the last open assignment should end the session.
    await q
      .select({ id: run.id })
      .from(run)
      .where(eq(run.id, current.runId))
      .for("update");
    const assignment = await requireAssignment(tx);
    const research = workQueueGapViews.find(
      (view) => view.family === "research" && view.entity === target.entityKind,
    );
    if (research) {
      const ids = [target.entityId];
      await publishQualitySnapshots(tx, {
        kind: research.entity,
        ids,
        rows: await prepareQualityPublications(tx, research.entity, ids),
      });
    }
    await completeOperation(
      q,
      { runId: assignment.runId, operationId: operationId(record) },
      assignment.result,
    );
    const [open] = await q
      .select({ id: runOperation.id })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, assignment.runId),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
        ),
      )
      .limit(1);
    if (!open) {
      await q
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, assignment.runId));
      await queueRunSummary(tx, assignment.runId);
    }
    return { completed: true, runCompleted: !open };
  });
}

export async function readMemberSession(
  db: Database,
  actor: ActorContext,
  code: string,
) {
  const q = getDb(db);
  const [session] = await q
    .select({ id: run.id, shortcode: run.shortcode, status: run.status })
    .from(run)
    .where(
      and(
        eq(run.shortcode, code),
        actor.runId ? eq(run.id, actor.runId) : undefined,
        eq(run.purpose, "member_session"),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
        notDeleted(run),
      ),
    );
  if (!session)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "This Member session is not available to this member.",
    );
  const rows = await q
    .select({
      result: runOperation.result,
      state: runOperation.state,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(eq(runOperation.runId, session.id), eq(runOperation.kind, KIND)),
    );
  return {
    run: session.shortcode,
    availableCommands:
      (await readRunCommands(db, [session.id], actor)).get(session.id)
        ?.availableCommands ?? [],
    assignments: rows.map((row) => ({
      record: z.object({ record: z.string() }).parse(row.result).record,
      state:
        row.state === "completed"
          ? ("completed" as const)
          : session.status !== "running"
            ? ("released" as const)
            : ("active" as const),
    })),
  };
}
