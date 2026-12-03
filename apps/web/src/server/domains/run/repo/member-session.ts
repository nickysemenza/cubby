import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import { COHORT_LIFETIME_MS } from "@cubby/schemas/import-run-agent";
import { importOperationStatusOut } from "@cubby/schemas/purchase-import";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run, runOperation, runStep } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  completeOperation,
  insertOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { householdWrite, resolveForRead } from "~/server/kernel/api";
import {
  enterWriteTransaction,
  HouseholdWriteBusyError,
} from "~/server/kernel/gate";

const LEASE_MS = 30 * 60_000;
const COHORT_RENEW_MS = 10 * 60_000;
const BUSY_RENEW_MS = 30_000;
const KIND = "member_session_assignment";
const operationId = (id: string) => `member-session:${id}`;
const withinCohortLifetime = sql`${run.startedAt} + ${COHORT_LIFETIME_MS} * interval '1 millisecond' > clock_timestamp()`;
const completed = sql<boolean>`EXISTS (SELECT 1 FROM "RunOperation" receipt WHERE receipt."runId" = "RunOperation"."runId" AND receipt.kind IN ('target_outcome', 'member_session_evidence') AND receipt.state = ${runStatus.enum.completed} AND receipt."completedAt" >= "RunOperation"."startedAt" AND receipt."completedAt" <= "RunOperation"."updatedAt" + interval '30 minutes' AND receipt.result #>> '{target,state}' = ${runStatus.enum.completed} AND receipt.result #>> '{target,entityId}' = "RunOperation".result->>'entityId' AND receipt.result #>> '{target,entityKind}' = "RunOperation".result->>'entityKind')`;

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
        gt(runOperation.updatedAt, new Date(Date.now() - LEASE_MS)),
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
    .select({ id: runOperation.id })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, runId),
        actor.runId ? eq(run.id, actor.runId) : undefined,
        actor.runId ? withinCohortLifetime : undefined,
        eq(run.purpose, actor.runId ? "agent_work" : "member_session"),
        eq(run.status, "running"),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
        isNull(run.deletedAt),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        gt(runOperation.updatedAt, new Date(Date.now() - LEASE_MS)),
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
}

/** Claims only Member-session coordination, never the Worker's provider Asks. */
export async function startMemberSession(
  db: Database,
  actor: ActorContext,
  records: string[],
  eligible: (tx: Database, id: string) => Promise<boolean>,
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
    (routine && records.length > 5) ||
    new Set(records).size !== records.length
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Select each record once from a member session.",
    );
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const cutoff = new Date(now - LEASE_MS);
    const claimed = await q
      .select({ id: runOperation.operationId })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          inArray(run.purpose, ["agent_work", "member_session"]),
          sql`(${run.purpose} = ${runPurpose.enum.member_session} OR ${withinCohortLifetime})`,
          eq(run.status, "running"),
          isNull(run.retiredAt),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
          gt(runOperation.updatedAt, cutoff),
          inArray(runOperation.operationId, records.map(operationId)),
        ),
      );
    if (claimed.length)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "A selected record is already claimed by a Member session.",
      );
    const targets = [];
    for (const id of records) {
      if (!(await eligible(tx, id)))
        throw createAppError(
          "MACHINERY_DECISION_NOT_OFFERED",
          "A selected record no longer has Agent work.",
        );
      const record = await resolveForRead(tx, id);
      if (!record || record.shortcode !== id)
        throw createAppError(
          "MACHINERY_DECISION_NOT_OFFERED",
          "A selected record changed. Refresh the queue.",
        );
      targets.push({
        record: id,
        entityId: record.id,
        entityKind: record.entity,
      });
    }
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
      await Promise.all(
        targets.map(async (target) => ({
          runId,
          operationId: operationId(target.record),
          kind: KIND,
          inputFingerprint: await sha256Hex(target.record),
          result: target,
        })),
      ),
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
      expiresAt: new Date(now + LEASE_MS).toISOString(),
    };
  });
}

/** Return the next renewal check, or null when the cohort has no live assignments.
 * A busy gate cannot stop execution while the existing leases are still live. */
export async function maintainCohortLeases(
  db: Database,
  runId: RunId,
): Promise<number | null> {
  const live = sql`r.id=${runId} AND r.purpose=${runPurpose.enum.agent_work} AND r.status=${runStatus.enum.running}
    AND r."retiredAt" IS NULL AND ${notDeleted("r")} AND a."runId"=r.id
    AND r."startedAt" + ${COHORT_LIFETIME_MS} * interval '1 millisecond' > clock_timestamp()
    AND a.kind=${KIND} AND a.state=${importOperationStatusOut.shape.state.enum.started}
    AND a."updatedAt" > clock_timestamp() - interval '30 minutes'`;
  const {
    rows: [lease],
  } = await getDb(db).execute<{ oldest: number | null }>(sql`
    SELECT extract(epoch FROM min(a."updatedAt"))::float8 * 1000 AS oldest
    FROM "RunOperation" a JOIN "Run" r ON ${live}`);
  if (lease?.oldest == null) return null;
  const next = lease.oldest + COHORT_RENEW_MS;
  if (next > Date.now()) return next;
  try {
    return await withTransactionDatabase(db, async (tx) => {
      const q = getDb(tx);
      await enterWriteTransaction(q, {
        lane: "money",
        mode: "queued",
        nonblockingGate: true,
      });
      const { rows } = await q.execute<{ renewed: number }>(sql`
        UPDATE "RunOperation" a SET "updatedAt"=clock_timestamp()
        FROM "Run" r WHERE ${live} RETURNING 1 AS renewed
      `);
      return rows.length ? Date.now() + COHORT_RENEW_MS : null;
    });
  } catch (error) {
    if (!(error instanceof HouseholdWriteBusyError)) throw error;
    const expiresAt = lease.oldest + LEASE_MS;
    return expiresAt > Date.now()
      ? Math.min(expiresAt, Date.now() + BUSY_RENEW_MS)
      : null;
  }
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
      AND a.kind='member_session_assignment' AND a.state=${importOperationStatusOut.shape.state.enum.started} AND a."updatedAt" > clock_timestamp() - interval '30 minutes')`,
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
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const [session] = await q
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          eq(run.shortcode, code),
          actor.runId ? eq(run.id, actor.runId) : undefined,
          actor.runId ? withinCohortLifetime : undefined,
          eq(run.purpose, actor.runId ? "agent_work" : "member_session"),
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
  hasAgentWork: (tx: Database, id: string) => Promise<boolean>,
) {
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const [assignment] = await q
      .select({
        runId: run.id,
        result: runOperation.result,
        updatedAt: runOperation.updatedAt,
        hasReceipt: completed,
      })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          eq(run.shortcode, code),
          actor.runId ? eq(run.id, actor.runId) : undefined,
          actor.runId ? withinCohortLifetime : undefined,
          eq(run.purpose, actor.runId ? "agent_work" : "member_session"),
          eq(run.status, "running"),
          eq(run.actorUserId, actor.userId),
          isNull(run.retiredAt),
          eq(runOperation.kind, KIND),
          eq(runOperation.operationId, operationId(record)),
          eq(runOperation.state, "started"),
        ),
      )
      .limit(1);
    if (!assignment || assignment.updatedAt.getTime() <= Date.now() - LEASE_MS)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The assignment is not active. Refresh the session.",
      );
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
    if (!receipt || (await hasAgentWork(tx, record)))
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "A matching session receipt and no remaining Agent work are required.",
      );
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
) {
  const q = getDb(db);
  return q
    .select({
      userId: run.actorUserId,
      party: run.ledgerPartyId,
      code: run.shortcode,
      target: runOperation.result,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, runId),
        withinCohortLifetime,
        eq(run.purpose, "agent_work"),
        eq(run.status, "running"),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        gt(runOperation.updatedAt, new Date(Date.now() - LEASE_MS)),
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
      updatedAt: runOperation.updatedAt,
      state: runOperation.state,
    })
    .from(runOperation)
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
            : row.updatedAt.getTime() + LEASE_MS <= Date.now()
              ? ("expired" as const)
              : ("claimed" as const),
      expiresAt: new Date(row.updatedAt.getTime() + LEASE_MS).toISOString(),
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
    .select({ result: runOperation.result, updatedAt: runOperation.updatedAt })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        inArray(run.purpose, ["agent_work", "member_session"]),
        sql`(${run.purpose} = ${runPurpose.enum.member_session} OR ${withinCohortLifetime})`,
        eq(run.status, "running"),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
        eq(runOperation.kind, KIND),
        eq(runOperation.state, "started"),
        gt(runOperation.updatedAt, new Date(Date.now() - LEASE_MS)),
        inArray(runOperation.operationId, records.map(operationId)),
      ),
    );
  return {
    claimed: rows.map((row) => ({
      record: z.object({ record: z.string() }).parse(row.result).record,
      expiresAt: new Date(row.updatedAt.getTime() + LEASE_MS).toISOString(),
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
        sql`${runOperation.updatedAt} + interval '30 minutes' > clock_timestamp()`,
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
