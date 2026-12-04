import { auditLogActionSchema } from "@cubby/schemas/audit";
import { auditChannelSchema, type ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import {
  commitPurchaseImportOut,
  importOperationStatusOut,
} from "@cubby/schemas/purchase-import";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { workQueueGapViews } from "@cubby/schemas/work-queue";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityIdentity, run, runOperation } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  assignmentEndsAt,
  liveRecordAssignment,
  MEMBER_ASSIGNMENT_LEASE_MS,
} from "~/server/domains/run/repo/member-session-lease";
import {
  completeOperation,
  insertOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { assertRecordWorkUnchanged } from "~/server/generic/audit-log/repo/audit-log";
import { householdWrite, resolveForRead } from "~/server/kernel/api";

const KIND = "member_session_assignment";
const operationId = (id: string) => `member-session:${id}`;

const commitOutcome = commitPurchaseImportOut.shape.items.element.shape.outcome;
const operationState = importOperationStatusOut.shape.state;

const completedReceipt = (condition = sql`true`) =>
  sql<boolean>`EXISTS (SELECT 1 FROM "RunOperation" receipt WHERE receipt."runId" = "RunOperation"."runId" AND receipt.kind IN ('target_outcome', 'member_session_evidence') AND receipt.state = ${runStatus.enum.completed} AND receipt."completedAt" >= "RunOperation"."startedAt" AND receipt."completedAt" <= ${assignmentEndsAt()} AND receipt.result #>> '{target,state}' = ${runStatus.enum.completed} AND receipt.result #>> '{target,entityId}' = "RunOperation".result->>'entityId' AND receipt.result #>> '{target,entityKind}' = "RunOperation".result->>'entityKind' AND ${condition})`;

const changedAuditRow = sql`(change.action <> ${auditLogActionSchema.enum.update} OR EXISTS (
  SELECT 1 FROM jsonb_each(coalesce(change.changes, '{}'::jsonb)) AS field(key, value)
  WHERE field.value->'from' IS DISTINCT FROM field.value->'to'
))`;

/** Committed member-authored writes on the assigned record (or a Purchase's Expenses) during the lease. */
const completedMemberAudit = sql<boolean>`(
  EXISTS (
    SELECT 1 FROM "AuditLog" change
    WHERE change."entityKind" = "RunOperation".result->>'entityKind'
      AND change."entityId" = ("RunOperation".result->>'entityId')::uuid
      AND change."userId" = "Run"."actorUserId"
      AND change.channel <> ${sqlEnumConstant(auditChannelSchema, "system")}
      AND change.provenance IS NULL
      AND change."createdAt" >= "RunOperation"."startedAt"
      AND change."createdAt" <= ${assignmentEndsAt()}
      AND ${changedAuditRow}
  )
  OR (
    "RunOperation".result->>'entityKind' = ${entitySchema.enum.purchase}
    AND EXISTS (
      SELECT 1 FROM "AuditLog" change
      JOIN "Expense" line ON line.id = change."entityId"
      WHERE change."entityKind" = ${entitySchema.enum.expense}
        AND line."purchaseId" = ("RunOperation".result->>'entityId')::uuid
        AND ${notDeleted("line")}
        AND change."userId" = "Run"."actorUserId"
        AND change.channel <> ${sqlEnumConstant(auditChannelSchema, "system")}
        AND change.provenance IS NULL
        AND change."createdAt" >= "RunOperation"."startedAt"
        AND change."createdAt" <= ${assignmentEndsAt()}
        AND ${changedAuditRow}
    )
  )
)`;

/** Committed Purchase itemizations run on their own file_import/mail_import Run owned by the same member. */
const completedPurchaseImport = sql<boolean>`(
  "RunOperation".result->>'entityKind' = ${entitySchema.enum.purchase}
  AND EXISTS (
    SELECT 1 FROM "Run" import_run
    JOIN "RunOperation" commit_op ON commit_op."runId" = import_run.id
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(commit_op.result->'items', '[]'::jsonb)) item
    WHERE import_run."actorUserId" = "Run"."actorUserId"
      AND import_run.purpose IN (${sqlEnumConstant(runPurpose, "file_import")}, ${sqlEnumConstant(runPurpose, "mail_import")})
      AND ${notDeleted("import_run")}
      AND import_run."retiredAt" IS NULL
      AND commit_op.kind = 'commit_purchase_import'
      AND commit_op.state = ${sqlEnumConstant(operationState, "completed")}
      AND commit_op."completedAt" >= "RunOperation"."startedAt"
      AND commit_op."completedAt" <= ${assignmentEndsAt()}
      AND item->>'purchaseId' = "RunOperation".result->>'record'
      AND item->>'outcome' IN (${sqlEnumConstant(commitOutcome, "created")}, ${sqlEnumConstant(commitOutcome, "updated")})
  )
)`;

const completed = sql<boolean>`(${completedReceipt()} OR ${completedMemberAudit} OR ${completedPurchaseImport})`;
const completedResearchOutcome =
  completedReceipt(sql`split_part(receipt."operationId", ':', 1)
  IN ('research-wait', 'research-exception', 'research-duplicate', 'field-research')`);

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
        eq(run.purpose, "member_session"),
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

export async function startMemberSession(
  db: Database,
  actor: ActorContext,
  records: string[],
  eligible: (source: Database, id: string) => Promise<boolean>,
  now = Date.now(),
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
          eq(run.purpose, "member_session"),
          eq(run.status, "running"),
          isNull(run.retiredAt),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
          liveRecordAssignment(),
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
      expiresAt: new Date(now + MEMBER_ASSIGNMENT_LEASE_MS).toISOString(),
    };
  });
}

/** A lost session cannot renew after its lease: another session may own it. */
export async function heartbeatMemberSession(
  db: Database,
  actor: ActorContext,
  code: string,
  now?: number,
) {
  if (actor.runId)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Renew an assignment from its Member session.",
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
    const renewedAt = new Date(now ?? Date.now());
    const assignments = await q
      .select({
        live: liveRecordAssignment(renewedAt),
      })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          eq(runOperation.runId, session.id),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
        ),
      );
    if (!assignments.length || assignments.some((item) => !item.live))
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "This session's assignments expired. Start a new session for current work.",
      );
    await q
      .update(runOperation)
      .set({ updatedAt: renewedAt })
      .where(
        and(
          eq(runOperation.runId, session.id),
          eq(runOperation.kind, KIND),
          eq(runOperation.state, "started"),
        ),
      );
    return {
      expiresAt: new Date(
        renewedAt.getTime() + MEMBER_ASSIGNMENT_LEASE_MS,
      ).toISOString(),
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
  work: (
    source: Database,
    id: string,
    researchReceipt: boolean,
  ) => Promise<boolean>,
) {
  const incomplete = (hasReceipt: boolean, remaining: boolean) =>
    createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      !hasReceipt && remaining
        ? "A matching session receipt and no remaining Agent work are required."
        : !hasReceipt
          ? "A matching session receipt is required before completing this assignment."
          : "Completion requires no remaining Agent work on this record.",
    );
  const checkedAt = new Date();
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
          eq(run.purpose, "member_session"),
          eq(run.status, "running"),
          eq(run.actorUserId, actor.userId),
          isNull(run.retiredAt),
          eq(runOperation.kind, KIND),
          eq(runOperation.operationId, operationId(record)),
          eq(runOperation.state, "started"),
          liveRecordAssignment(),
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
  const current = await requireAssignment(db);
  const target = z
    .object({ entityId: z.uuid(), entityKind: z.string() })
    .parse(current.result);
  const purchaseVersion =
    target.entityKind === "purchase"
      ? await unwrapDb(db).execute<{ version: string }>(sql`
          SELECT xmin::text AS version FROM "Purchase"
          WHERE id = ${target.entityId}::uuid
        `)
      : null;
  const remaining = await work(db, record, current.researchOutcome);
  if (!current.hasReceipt || remaining)
    throw incomplete(current.hasReceipt, remaining);
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const assignment = await requireAssignment(tx);
    if (!assignment.hasReceipt) throw incomplete(false, false);
    await assertRecordWorkUnchanged(
      tx,
      [{ id: target.entityId, entity: target.entityKind }],
      checkedAt,
    );
    if (target.entityKind === "purchase") {
      // Expense writers touch the Purchase without adding a Purchase audit row.
      // Compare row versions: their timestamps can precede the preflight read.
      const { rows } = await unwrapDb(tx).execute<{ changed: number }>(sql`
        SELECT 1 FROM "Purchase"
        WHERE id = ${target.entityId}::uuid
          AND xmin::text IS DISTINCT FROM ${purchaseVersion?.rows[0]?.version ?? null}
        LIMIT 1
      `);
      if (rows.length)
        throw createAppError(
          "RECORD_WORK_STALE",
          "A record changed during the work check. Refresh it and try again.",
        );
    }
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
    return { completed: true, runCompleted: !remaining };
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
      expiresAt: assignmentEndsAt(),
      leased: liveRecordAssignment(),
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
            : !row.leased
              ? ("expired" as const)
              : ("claimed" as const),
      expiresAt: row.expiresAt.toISOString(),
    })),
  };
}
