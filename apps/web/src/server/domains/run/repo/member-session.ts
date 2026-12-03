import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import { COHORT_LIFETIME_MS } from "@cubby/schemas/import-run-agent";
import { importOperationStatusOut } from "@cubby/schemas/purchase-import";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { workQueueGapViews } from "@cubby/schemas/work-queue";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityIdentity, run, runOperation, runStep } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  completeOperation,
  insertOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { assertRecordWorkUnchanged } from "~/server/generic/audit-log/repo/audit-log";
import { householdWrite, resolveForRead } from "~/server/kernel/api";

const LEASE_MS = 30 * 60_000;
const KIND = "member_session_assignment";
const operationId = (id: string) => `member-session:${id}`;
export const cohortLeaseEndsAt = sql`${run.startedAt} + ${COHORT_LIFETIME_MS} * interval '1 millisecond'`;
export const withinCohortLifetime = sql`${cohortLeaseEndsAt} > clock_timestamp()`;
export const liveRecordAssignment = (
  cutoff = new Date(Date.now() - LEASE_MS),
) =>
  sql`CASE WHEN ${run.purpose}=${runPurpose.enum.agent_work} THEN ${withinCohortLifetime}
    ELSE ${runOperation.updatedAt} > ${cutoff.toISOString()}::timestamp END`;
const assignmentEndsAt =
  sql<Date>`CASE WHEN ${run.purpose}=${runPurpose.enum.agent_work}
  THEN ${cohortLeaseEndsAt} ELSE ${runOperation.updatedAt} + interval '30 minutes' END`.mapWith(
    runOperation.updatedAt,
  );
const completedReceipt = (condition = sql`true`) =>
  sql<boolean>`EXISTS (SELECT 1 FROM "RunOperation" receipt WHERE receipt."runId" = "RunOperation"."runId" AND receipt.kind IN ('target_outcome', 'member_session_evidence') AND receipt.state = ${runStatus.enum.completed} AND receipt."completedAt" >= "RunOperation"."startedAt" AND receipt."completedAt" <= ${assignmentEndsAt} AND receipt.result #>> '{target,state}' = ${runStatus.enum.completed} AND receipt.result #>> '{target,entityId}' = "RunOperation".result->>'entityId' AND receipt.result #>> '{target,entityKind}' = "RunOperation".result->>'entityKind' AND ${condition})`;
const completed = completedReceipt();
const completedResearchOutcome =
  completedReceipt(sql`split_part(receipt."operationId", ':', 1)
  IN ('research-wait', 'research-exception', 'research-duplicate')`);

export async function hasLiveMemberSessionAssignment(
  db: Database,
  record: string,
) {
  const [row] = await getDb(db)
    .select({ id: runOperation.id })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.purpose, "member_session"),
        eq(run.status, "running"),
        notDeleted(run),
        isNull(run.retiredAt),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        eq(runOperation.operationId, operationId(record)),
        liveRecordAssignment(),
      ),
    )
    .limit(1);
  return !!row;
}

/** Called under the household gate by a domain writer before its side effects. */
export async function assertMemberSessionAssignment(
  db: Database,
  actor: ActorContext,
  runId: RunId,
  entityKind: string,
  entityId: string,
) {
  const [row] = await getDb(db)
    .select({ startedAt: runOperation.startedAt })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, runId),
        actor.runId ? eq(run.id, actor.runId) : undefined,
        eq(run.purpose, actor.runId ? "agent_work" : "member_session"),
        eq(run.status, "running"),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
        isNull(run.deletedAt),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        liveRecordAssignment(),
        sql`${runOperation.result}->>'entityId' = ${entityId}`,
        sql`${runOperation.result}->>'entityKind' = ${entityKind}`,
      ),
    )
    .limit(1);
  if (!row)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "This record is not assigned to an active Member session.",
    );
  return row.startedAt;
}

/** Claims only Member-session coordination, never the Worker's provider Asks. */
export const PI_COHORT_RECORD_LIMIT = 20;

export async function startMemberSession(
  db: Database,
  actor: ActorContext,
  records: string[],
  eligible: (source: Database, id: string) => Promise<boolean>,
  now = Date.now(),
  routine?: {
    cause: string;
    basis: string;
    workCause?: string;
    work?: z.JSONType[];
  },
) {
  if (
    actor.runId ||
    !records.length ||
    (routine && records.length > PI_COHORT_RECORD_LIMIT) ||
    new Set(records).size !== records.length
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Select each record once from a member session.",
    );
  const changed = () =>
    createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "A selected record changed. Refresh the queue.",
    );
  const checkedAt = new Date();
  const targets: {
    result: { record: string; entityId: string; entityKind: string };
    operationId: string;
    inputFingerprint: string;
  }[] = [];
  for (const id of records) {
    if (!(await eligible(db, id)))
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "A selected record no longer has Agent work.",
      );
    const record = await resolveForRead(db, id);
    if (!record || record.shortcode !== id) throw changed();
    targets.push({
      result: { record: id, entityId: record.id, entityKind: record.entity },
      operationId: operationId(id),
      inputFingerprint: await sha256Hex(id),
    });
  }
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const claimed = await q
      .select({ id: runOperation.operationId })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          inArray(run.purpose, ["agent_work", "member_session"]),
          eq(run.status, "running"),
          isNull(run.retiredAt),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
          liveRecordAssignment(new Date(now - LEASE_MS)),
          inArray(runOperation.operationId, records.map(operationId)),
        ),
      );
    if (claimed.length)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "A selected record is already claimed by a Member session.",
      );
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
    if (live.length !== targets.length) throw changed();
    await assertRecordWorkUnchanged(
      tx,
      targets.map(({ result }) => ({
        id: result.entityId,
        entity: result.entityKind,
      })),
      checkedAt,
    );
    if (
      !routine &&
      actor.channel !== "system" &&
      !actor.agentId?.startsWith("pi:")
    ) {
      await q.execute(sql`UPDATE "RunOperation" c SET result=c.result - 'memberStopped'
        FROM "Run" r WHERE r.id=c."runId" AND r."actorUserId"=${actor.userId}
        AND c.kind='agent_work_cohort' AND c.result ? 'memberStopped'
        AND c.result->'memberStopped' <@ ${JSON.stringify(records)}::jsonb`);
    }
    const runId = await ensureRun(tx, actor, {
      purpose: routine ? "agent_work" : "member_session",
      trigger: routine ? "scheduled" : "manual",
      execution: false,
      notes: routine?.cause,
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
    if (routine) {
      const { dispatchStartedRun } = await import("./coordinator-dispatch");
      const { coordinatorModelFor, importRunAgentIdentity } =
        await import("@cubby/schemas/import-run-agent");
      const eventId = crypto.randomUUID();
      await q
        .update(run)
        .set({
          dispatchEventId: eventId,
          coordinatorModel: coordinatorModelFor("agent_work"),
          agentSessionId: importRunAgentIdentity(runId, "agent_work"),
        })
        .where(eq(run.id, runId));
      await insertOperation(q, {
        runId,
        operationId: "cohort",
        kind: "agent_work_cohort",
        inputFingerprint: routine.basis,
        state: "completed",
        result: {
          kind: "agent_work",
          cause: routine.cause,
          workCause: routine.workCause ?? routine.cause,
          records,
          work: routine.work ?? [],
        },
      });
      await dispatchStartedRun(tx, {
        id: runId,
        eventId,
        purpose: "agent_work",
      });
    }
    return {
      run: runShortcode.parse(created.shortcode),
      records,
      expiresAt: new Date(
        now + (routine ? COHORT_LIFETIME_MS : LEASE_MS),
      ).toISOString(),
    };
  });
}

/** One read for the startup signal. Only the still-leased part of the saved offer is visible. */
export async function readCohortBrief(db: Database, runId: RunId) {
  const [row] = await getDb(db)
    .select({
      run: run.shortcode,
      metadata: runOperation.result,
      leased: sql<
        string[]
      >`ARRAY(SELECT a.result->>'record' FROM "RunOperation" a WHERE a."runId"=${run.id}
      AND a.kind='member_session_assignment' AND a.state=${importOperationStatusOut.shape.state.enum.started})`,
    })
    .from(run)
    .innerJoin(
      runOperation,
      and(
        eq(runOperation.runId, run.id),
        eq(runOperation.operationId, "cohort"),
      ),
    )
    .where(
      and(
        eq(run.id, runId),
        withinCohortLifetime,
        eq(run.purpose, "agent_work"),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        isNull(run.deletedAt),
      ),
    );
  if (!row) return null;
  const metadata = z
    .object({
      cause: z.string(),
      work: z
        .array(z.object({ record: z.string() }).catchall(z.json()))
        .default([]),
    })
    .parse(row.metadata);
  return {
    run: row.run,
    cause: metadata.cause,
    work: metadata.work.filter((item) => row.leased.includes(item.record)),
  };
}

/** A lost session cannot renew after its lease: another session may own it. */
export async function heartbeatMemberSession(
  db: Database,
  actor: ActorContext,
  code: string,
  now = Date.now(),
) {
  if (actor.runId)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Cohort leases cannot be renewed.",
    );
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const [session] = await q
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          eq(run.shortcode, code),
          eq(run.purpose, "member_session"),
          eq(run.actorUserId, actor.userId),
          eq(run.status, "running"),
          isNull(run.retiredAt),
        ),
      );
    if (!session)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "This Member session is not running for this member.",
      );
    const assignments = await q
      .select({
        updatedAt: runOperation.updatedAt,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, session.id),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
        ),
      );
    if (
      !assignments.length ||
      assignments.some((item) => item.updatedAt.getTime() <= now - LEASE_MS)
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "This session's assignments expired. Start a new session for current work.",
      );
    await q
      .update(runOperation)
      .set({ updatedAt: new Date(now) })
      .where(
        and(
          eq(runOperation.runId, session.id),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
        ),
      );
    return {
      expiresAt: new Date(now + LEASE_MS).toISOString(),
      renewed: assignments.length,
    };
  });
}

/** A receipt and the current queue both have to settle the assigned record. */
export async function completeMemberSessionAssignment(
  db: Database,
  actor: ActorContext,
  code: string,
  record: string,
  work:
    | ((
        source: Database,
        id: string,
        researchReceipt: boolean,
      ) => Promise<boolean>)
    | { generation: string | null; expiredAt?: Date; checkedAt: Date },
) {
  const incomplete = () =>
    createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "A matching session receipt and no remaining Agent work are required.",
    );
  const cohort = typeof work === "function" ? undefined : work;
  const checkedAt = cohort?.checkedAt ?? new Date();
  const requireAssignment = async (source: Database) => {
    const [assignment] = await getDb(source)
      .select({
        runId: run.id,
        result: runOperation.result,
        hasReceipt: completed,
        researchOutcome: completedResearchOutcome,
      })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          eq(run.shortcode, code),
          actor.runId ? eq(run.id, actor.runId) : undefined,
          !cohort
            ? undefined
            : sql`${run.dispatchEventId} IS NOT DISTINCT FROM ${cohort.generation}::text`,
          eq(run.purpose, actor.runId ? "agent_work" : "member_session"),
          eq(run.status, "running"),
          eq(run.actorUserId, actor.userId),
          isNull(run.retiredAt),
          eq(runOperation.kind, KIND),
          eq(runOperation.operationId, operationId(record)),
          eq(runOperation.state, "started"),
          actor.runId && cohort?.expiredAt
            ? sql`${cohortLeaseEndsAt} <= ${cohort.expiredAt.toISOString()}::timestamp`
            : liveRecordAssignment(),
        ),
      )
      .limit(1);
    if (!assignment)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The assignment is not active. Refresh the session.",
      );
    return assignment;
  };
  if (typeof work === "function") {
    const assignment = await requireAssignment(db);
    const remaining = await work(db, record, assignment.researchOutcome);
    if ((!actor.runId && !assignment.hasReceipt) || remaining)
      throw incomplete();
  }
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const assignment = await requireAssignment(tx);
    let receipt = assignment.hasReceipt;
    if (!receipt && actor.runId) {
      // Reconciliation executes in its own child Run. Only a finished successful selection
      // can supply the parent's per-record outcome, inside the original live lease.
      const [finished] = await q
        .select({ id: run.id })
        .from(run)
        .innerJoin(runStep, eq(runStep.runId, run.id))
        .where(
          and(
            eq(runStep.key, "reconcile_records"),
            eq(runStep.state, "done"),
            eq(runStep.failed, 0),
            gt(runStep.done, 0),
            cohort?.expiredAt
              ? sql`${run.endedAt} <= ${cohort.expiredAt.toISOString()}::timestamp`
              : undefined,
            eq(run.parentRunId, actor.runId),
            eq(run.purpose, "sweep"),
            eq(run.status, "completed"),
            isNull(run.deletedAt),
            isNull(run.retiredAt),
            sql`${run.input}->'families' @> ${JSON.stringify([{ family: "reconciliation", scope: { records: [{ id: record }] } }])}::jsonb`,
          ),
        )
        .limit(1);
      if (finished) {
        const target = z
          .object({ entityKind: z.string(), entityId: z.string() })
          .parse(assignment.result);
        await insertOperation(
          q,
          {
            runId: actor.runId,
            operationId: `sweep:${finished.id}:${record}`,
            kind: "member_session_evidence",
            state: "completed",
            inputFingerprint: finished.id,
            result: {
              sweepRunId: finished.id,
              target: { ...target, state: "completed" },
            },
          },
          { ifAbsent: true },
        );
        receipt = true;
      }
    }
    if (!receipt) throw incomplete();
    const target = z
      .object({ entityId: z.uuid(), entityKind: z.string() })
      .parse(assignment.result);
    await assertRecordWorkUnchanged(
      tx,
      [{ id: target.entityId, entity: target.entityKind }],
      checkedAt,
    );
    const research = workQueueGapViews.find(
      (view) => view.family === "research" && view.entity === target.entityKind,
    );
    if (research) {
      const { prepareQualityPublications, publishQualitySnapshots } =
        await import("~/server/generic/data-quality/repo/stored");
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
    const [remaining] = await q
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
    if (!remaining) {
      const kernel = await import("~/server/kernel/api");
      await kernel.lockWrites(tx, {
        table: run,
        ids: [assignment.runId],
        columns: ["status", "endedAt"],
      });
      await q
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, assignment.runId));
      await kernel.emitWrites(tx, {
        table: run,
        entity: "run",
        ids: [assignment.runId],
        columns: ["status", "endedAt"],
      });
    }
    if (!remaining && actor.runId) {
      const { agentAdmissionPass } =
        await import("~/server/workflows/purchase-discovery-pass");
      await (
        await import("~/server/kernel/api")
      ).startPass(tx, agentAdmissionPass);
    }
    return { completed: true, runCompleted: !remaining };
  });
}

/** Consume committed outcomes outside the writer. The lease, receipt and concurrent
 * record writes are fenced again in the short completion transaction. */
export async function cohortOutcomeAssignments(
  db: Database,
  runId: RunId,
  includeChildSweep = false,
  expiry?: { at: Date; generation: string | null },
) {
  const q = getDb(db);
  return q
    .select({
      userId: run.actorUserId,
      party: run.ledgerPartyId,
      code: run.shortcode,
      generation: run.dispatchEventId,
      target: runOperation.result,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, runId),
        expiry
          ? sql`${cohortLeaseEndsAt} <= ${expiry.at.toISOString()}::timestamp AND ${run.dispatchEventId} IS NOT DISTINCT FROM ${expiry.generation}::text`
          : withinCohortLifetime,
        eq(run.purpose, "agent_work"),
        eq(run.status, "running"),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        includeChildSweep ? undefined : completed,
      ),
    );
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
        inArray(run.purpose, ["agent_work", "member_session"]),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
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
      expiresAt: assignmentEndsAt,
      state: runOperation.state,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(eq(runOperation.runId, session.id), eq(runOperation.kind, KIND)),
    );
  return {
    run: session.shortcode,
    assignments: rows.map((row) => ({
      record: z.object({ record: z.string() }).parse(row.result).record,
      state:
        row.state === "completed"
          ? ("completed" as const)
          : session.status !== "running"
            ? ("released" as const)
            : row.expiresAt.getTime() <= Date.now()
              ? ("expired" as const)
              : ("claimed" as const),
      expiresAt: row.expiresAt.toISOString(),
    })),
  };
}

/** Active claims owned by this member; another member's Run stays private. */
export async function readMemberSessionAssignments(
  db: Database,
  actor: ActorContext,
  records: string[],
) {
  if (!records.length) return { claimed: [] };
  const rows = await getDb(db)
    .select({ result: runOperation.result, expiresAt: assignmentEndsAt })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        inArray(run.purpose, ["agent_work", "member_session"]),
        eq(run.status, "running"),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        liveRecordAssignment(),
        inArray(runOperation.operationId, records.map(operationId)),
      ),
    );
  return {
    claimed: rows.map((row) => ({
      record: z.object({ record: z.string() }).parse(row.result).record,
      expiresAt: row.expiresAt.toISOString(),
    })),
  };
}

/** Check the retained record identities in one query before admitting or applying a Pi Sweep. */
export async function assertPiRecordLeases(
  db: Database,
  runId: RunId,
  userId: ActorContext["userId"] | null,
  records: readonly { entity: string; id: string }[],
) {
  const refused = () =>
    createAppError(
      "RUN_CONTROL_REFUSED",
      "The Pi needs a current lease on every selected record.",
    );
  if (!userId || !records.length || records.length > 20) throw refused();
  const rows = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, runId),
        withinCohortLifetime,
        eq(run.purpose, "agent_work"),
        eq(run.actorUserId, userId),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        isNull(run.deletedAt),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        inArray(
          runOperation.operationId,
          records.map((item) => operationId(item.id)),
        ),
      ),
    );
  const assigned = rows.map((row) =>
    z.object({ record: z.string(), entityKind: z.string() }).parse(row.result),
  );
  if (
    !records.every((item) =>
      assigned.some(
        (a) => a.record === item.id && a.entityKind === item.entity,
      ),
    )
  )
    throw refused();
}
