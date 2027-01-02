import { createHash } from "node:crypto";

import type { ActorContext } from "@cubby/schemas/context";
import {
  correctMaintenanceOccurrenceInput,
  type CorrectMaintenanceOccurrenceInput,
  maintenanceCandidateReviewLimit,
  maintenanceNameKey as normalizedName,
  type MaintenanceOccurrenceOut,
  recordMaintenanceOccurrenceInput,
  type RecordMaintenanceOccurrenceInput,
} from "@cubby/schemas/household-maintenance";
import {
  parseEntityId,
  taskShortcode,
  type ProductId,
  type ProjectId,
  type TaskId,
  type TaskShortcode,
} from "@cubby/schemas/identifiers";
import type { Trade } from "@cubby/schemas/task-fields";
import {
  and,
  eq,
  getColumnTable,
  isNull,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  edgeScopeWhere,
  INCOMING_EDGES,
} from "~/server/db/entity-incoming-edges";
import { getDb, withTransactionOn } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  dataExceptionRecord,
  entityImagePreference,
  product,
  project,
  task,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

import { createTask } from "./crud";

type Tx = DrizzleTransaction;
type OperationDb = Database | Tx;
type Held = Extract<MaintenanceOccurrenceOut, { status: "held" }>;
type RecordInput = z.output<typeof recordMaintenanceOccurrenceInput>;
type DistinctFrom = NonNullable<RecordInput["distinctFrom"]>;

const factsSchema = recordMaintenanceOccurrenceInput
  .pick({ name: true, trade: true, completedOn: true, projectId: true })
  .extend({
    subjectProductId: recordMaintenanceOccurrenceInput.shape.subjectProductId
      .unwrap()
      .nullable(),
  });
type Facts = z.output<typeof factsSchema>;

const occurrenceField = "maintenanceOccurrence";
const correctionField = "maintenanceOccurrenceCorrection";
const storedOccurrence = z.strictObject({
  version: z.literal(1),
  evidenceKey: z.string(),
  facts: factsSchema,
  creationSnapshot: z.string(),
});

const effectiveProject = effectiveFieldSql<ProjectId | null>(
  "task",
  "projectId",
);
const effectiveSubject = effectiveFieldSql<ProductId | null>(
  "task",
  "subjectProductId",
);
const effectiveTrade = effectiveFieldSql<Trade | null>("task", "trade");
const completionFields = {
  id: task.id,
  shortcode: task.shortcode,
  name: task.name,
  trade: effectiveTrade,
  projectId: effectiveProject,
  subjectProductId: effectiveSubject,
  completedOn: task.completedOn,
  status: task.status,
};
const taskSnapshot = sql`to_jsonb(${sql.identifier("Task")})`;
const parentTask = alias(task, "maintenanceParent");

function held(
  projectId: Facts["projectId"],
  reason: Held["reason"],
  taskIds?: TaskShortcode[],
): Held {
  return {
    status: "held",
    projectId,
    reason,
    ...(taskIds?.length ? { taskIds } : {}),
  };
}

const evidenceKeyOf = (evidenceRef: string) =>
  createHash("sha256").update(evidenceRef).digest("hex");

function sameFacts(left: Facts, right: Facts) {
  return (
    left.projectId === right.projectId &&
    left.subjectProductId === right.subjectProductId &&
    left.trade === right.trade &&
    left.completedOn === right.completedOn &&
    normalizedName(left.name) === normalizedName(right.name)
  );
}

function matchesCompletion(
  row: Pick<
    typeof task.$inferSelect,
    | "projectId"
    | "subjectProductId"
    | "name"
    | "trade"
    | "completedOn"
    | "status"
  >,
  facts: Facts,
  projectId: ProjectId,
  subjectId: ProductId | null,
) {
  return (
    row.status === "done" &&
    row.projectId === projectId &&
    row.subjectProductId === subjectId &&
    row.trade === facts.trade &&
    row.completedOn === facts.completedOn &&
    normalizedName(row.name) === normalizedName(facts.name)
  );
}

async function lockOccurrence(
  tx: Tx,
  projectId: Facts["projectId"],
  evidenceKey: string,
) {
  // Evidence identities are household-wide. Take this lock first even when
  // two callers submit the same key against different Projects.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`maintenance-occurrence:${evidenceKey}`}, 0))`,
  );
  const [locked] = await tx
    .select({ id: project.id })
    .from(project)
    .where(and(eq(project.shortcode, projectId), notDeleted(project)))
    .for("update");
  return locked?.id;
}

const occurrenceMarker = sql`${auditLog.changes}->${occurrenceField}::text->'to'`;

async function readOccurrence(tx: Tx, evidenceKey: string) {
  const rows = await tx
    .select({
      auditId: auditLog.id,
      entityId: auditLog.entityId,
      marker: occurrenceMarker,
      identity: entityIdentity,
    })
    .from(auditLog)
    .leftJoin(entityIdentity, eq(entityIdentity.id, auditLog.entityId))
    .where(
      and(
        eq(auditLog.entityKind, "task"),
        eq(auditLog.action, "create"),
        sql`${occurrenceMarker}->>'evidenceKey' = ${evidenceKey}`,
      ),
    )
    .limit(2);
  if (!rows.length) return { status: "unclaimed" } as const;
  const [row] = rows;
  const receipt = storedOccurrence.safeParse(row?.marker);
  if (rows.length !== 1 || row?.identity?.kind !== "task" || !receipt.success)
    return { status: "invalid" } as const;
  const taskId = taskShortcode.safeParse(row.identity.shortcode);
  if (!taskId.success) return { status: "invalid" } as const;
  return {
    status: "claimed",
    ...row,
    entityId: parseEntityId("task", row.entityId),
    receipt: receipt.data,
    taskId: taskId.data,
    deleted: row.identity.deletedAt !== null,
  } as const;
}

type ClaimedOccurrence = Extract<
  Awaited<ReturnType<typeof readOccurrence>>,
  { status: "claimed" }
>;

async function isCorrected(tx: Tx, prior: ClaimedOccurrence) {
  if (!prior.deleted || prior.identity?.mergedIntoId) return false;
  const [tombstone] = await tx
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "task"),
        eq(auditLog.entityId, prior.entityId),
        eq(auditLog.action, "delete"),
        sql`${auditLog.changes}->${correctionField}::text->>'to' = ${prior.receipt.evidenceKey}`,
      ),
    )
    .limit(1);
  return Boolean(tombstone);
}

async function sameDayCandidates(
  tx: Tx,
  projectId: ProjectId,
  subjectId: ProductId | null,
  input: RecordInput,
) {
  const productVersion = (id: ProductId | SQL<ProductId | null>) =>
    tx
      .select({
        version: sql`jsonb_build_array(${product.id}, ${product.name}, ${product.updatedAt})`,
      })
      .from(product)
      .where(and(eq(product.id, id), notDeleted(product)));
  // Two identified subjects can establish different work on the same day.
  // A missing subject, a different title or a different trade cannot.
  const sameOrUnknownSubject = subjectId
    ? or(
        eq(effectiveSubject, subjectId),
        notExists(productVersion(effectiveSubject)),
      )
    : undefined;
  const parentVersion = tx
    .select({
      version: sql`jsonb_build_array(${parentTask.name}, ${parentTask.updatedAt})`,
    })
    .from(parentTask)
    .where(and(eq(parentTask.id, task.parentTaskId), notDeleted(parentTask)))
    .for("share");
  const projectVersion = tx
    .select({
      version: sql`jsonb_build_array(${project.name}, ${project.updatedAt})`,
    })
    .from(project)
    .where(eq(project.id, projectId));
  return (
    tx
      .select({
        ...completionFields,
        // Stored hierarchy and edits matter even when the effective completion is identical.
        snapshot: taskSnapshot,
        parentVersion: sql`(${parentVersion})`,
        projectVersion: sql`(${projectVersion})`,
        // The requested Project and Product are already locked by the writer.
        candidateProductVersion: sql`(${productVersion(effectiveSubject).for("share")})`,
        reportedProductVersion: subjectId
          ? sql`(${productVersion(subjectId)})`
          : sql`NULL`,
      })
      .from(task)
      .where(
        and(
          notDeleted(task),
          eq(effectiveProject, projectId),
          or(
            and(eq(task.completedOn, input.completedOn), sameOrUnknownSubject),
            and(
              isNull(task.completedOn),
              eq(task.status, "done"),
              or(
                eq(sql`lower(btrim(${task.name}))`, normalizedName(input.name)),
                subjectId
                  ? and(
                      eq(effectiveSubject, subjectId),
                      eq(effectiveTrade, input.trade),
                    )
                  : undefined,
              ),
            ),
          ),
        ),
      )
      .orderBy(task.shortcode)
      .limit(maintenanceCandidateReviewLimit + 1)
      // Ordinary edits use Task row locks independently of the Project lock.
      .for("share")
  );
}

function reviewedSameCandidates(reviewed: DistinctFrom, current: DistinctFrom) {
  const revisions = new Map(
    reviewed.map(({ taskId, revision }) => [taskId, revision]),
  );
  return (
    reviewed.length === current.length &&
    current.every(({ taskId, revision }) => revisions.get(taskId) === revision)
  );
}

async function checkCandidates(
  tx: Tx,
  projectId: ProjectId,
  subjectId: ProductId | null,
  input: RecordInput,
  facts: Facts,
  evidenceKey: string,
): Promise<Held | null> {
  const candidates = await sameDayCandidates(tx, projectId, subjectId, input);
  const taskIds = candidates.map(({ shortcode }) =>
    taskShortcode.parse(shortcode),
  );
  if (candidates.some(({ completedOn }) => completedOn === null))
    return held(input.projectId, "undated_candidate", taskIds);
  if (!candidates.length)
    return input.distinctFrom
      ? held(
          input.projectId,
          "task_changed",
          input.distinctFrom.map(({ taskId }) => taskId),
        )
      : null;

  const result = held(input.projectId, "ambiguous_same_day", taskIds);
  if (candidates.length > maintenanceCandidateReviewLimit) return result;
  const request = { ...facts, name: normalizedName(facts.name) };
  const distinctFrom = await Promise.all(
    candidates.map(async (candidate) => ({
      taskId: taskShortcode.parse(candidate.shortcode),
      revision: await sha256CanonicalJson({
        evidenceKey,
        request,
        candidate: z.json().parse(candidate),
      }),
    })),
  );
  return input.distinctFrom &&
    reviewedSameCandidates(input.distinctFrom, distinctFrom)
    ? null
    : { ...result, distinctFrom };
}

async function attachAuditMarker(
  tx: Tx,
  entityId: string,
  action: "create" | "delete",
  field: string,
  value: z.output<ReturnType<typeof z.json>>,
) {
  // This transaction made this Task or proved that its sole audit entry was
  // its creation. Exactly one matching row must be the canonical writer's.
  const receipts = await tx
    .update(auditLog)
    .set({
      changes: sql`coalesce(${auditLog.changes}, '{}'::jsonb) || ${JSON.stringify({ [field]: { from: null, to: value } })}::jsonb`,
    })
    .where(
      and(
        eq(auditLog.entityKind, "task"),
        eq(auditLog.entityId, entityId),
        eq(auditLog.action, action),
      ),
    )
    .returning({ id: auditLog.id });
  if (receipts.length !== 1)
    throw new Error("Missing unique maintenance Task audit receipt");
}

/** Caller verifies current authority and evidence before invoking this private writer. */
export async function recordMaintenanceOccurrence(
  db: OperationDb,
  rawInput: RecordMaintenanceOccurrenceInput,
  actor: ActorContext,
): Promise<MaintenanceOccurrenceOut> {
  const input = recordMaintenanceOccurrenceInput.parse(rawInput);
  const { evidenceRef, distinctFrom: _reviewed, ...fields } = input;
  const facts = {
    ...fields,
    subjectProductId: fields.subjectProductId ?? null,
  };
  const evidenceKey = evidenceKeyOf(evidenceRef);
  return withTransactionOn(db, async (tx) => {
    const projectId = await lockOccurrence(tx, input.projectId, evidenceKey);
    if (!projectId) return held(input.projectId, "project_missing");
    const prior = await readOccurrence(tx, evidenceKey);
    if (
      prior.status === "invalid" ||
      (prior.status === "claimed" && !sameFacts(facts, prior.receipt.facts))
    )
      return held(input.projectId, "evidence_conflict");
    if (prior.status === "claimed" && prior.deleted)
      return (await isCorrected(tx, prior))
        ? {
            status: "corrected",
            projectId: input.projectId,
            taskId: prior.taskId,
          }
        : held(input.projectId, "task_changed", [prior.taskId]);

    const subject = input.subjectProductId
      ? (
          await tx
            .select({ id: product.id })
            .from(product)
            .where(
              and(
                eq(product.shortcode, input.subjectProductId),
                notDeleted(product),
              ),
            )
            .for("share")
        )[0]
      : undefined;
    if (input.subjectProductId && !subject)
      return held(input.projectId, "subject_missing");
    const subjectId = subject?.id ?? null;

    if (prior.status === "claimed") {
      const [saved] = await tx
        .select(completionFields)
        .from(task)
        .where(and(eq(task.id, prior.entityId), notDeleted(task)));
      if (!saved || !matchesCompletion(saved, facts, projectId, subjectId))
        return held(input.projectId, "task_changed", [prior.taskId]);
      const correction = {
        projectId: input.projectId,
        evidenceRef,
        taskId: prior.taskId,
      };
      return {
        status: "existing",
        ...correctionIdentity(correction),
        correction,
      };
    }

    const hold = await checkCandidates(
      tx,
      projectId,
      subjectId,
      input,
      facts,
      evidenceKey,
    );
    if (hold) return hold;

    const { entityId, shortcode } = await createTask.withOutput(
      async (receipt) => receipt,
      tx,
      { ...fields, status: "done" },
      actor,
    );
    const [created] = await tx
      .select({ ...completionFields, snapshot: taskSnapshot })
      .from(task)
      .where(and(eq(task.id, entityId), notDeleted(task)));
    if (!created || !matchesCompletion(created, facts, projectId, subjectId))
      throw new Error("Maintenance Task did not save the reported completion");
    await attachAuditMarker(tx, entityId, "create", occurrenceField, {
      version: 1,
      evidenceKey,
      facts,
      creationSnapshot: await sha256CanonicalJson(
        z.json().parse(created.snapshot),
      ),
    });
    const correction = {
      projectId: input.projectId,
      taskId: taskShortcode.parse(shortcode),
      evidenceRef,
    };
    return { status: "created", ...correctionIdentity(correction), correction };
  });
}

function correctionIdentity({
  projectId,
  taskId,
}: z.output<typeof correctMaintenanceOccurrenceInput>) {
  return { projectId, taskId };
}

/** Check all declared incoming relationships and retained curation/decision rows. */
async function hasDependencies(tx: Tx, id: TaskId) {
  const relations = Object.values(INCOMING_EDGES.task).map((edge) => {
    const where = and(eq(edge.column, id), edgeScopeWhere(edge));
    return sql`EXISTS (SELECT 1 FROM ${getColumnTable(edge.column)} WHERE ${where})`;
  });
  const [result] = await tx
    .select({
      dependent: sql<boolean>`(${sql.join(
        [
          ...relations,
          sql`EXISTS (SELECT 1 FROM ${entityImagePreference} WHERE ${entityImagePreference.entityId} = ${id})`,
          sql`EXISTS (SELECT 1 FROM ${dataExceptionRecord} WHERE ${dataExceptionRecord.entityId} = ${id})`,
        ],
        sql` OR `,
      )})`,
    })
    .from(task)
    .where(eq(task.id, id));
  return result?.dependent !== false;
}

/** Resolve the original creation receipt without exposing its evidence key. */
export async function findMaintenanceReceipt(
  db: Database,
  taskId: TaskShortcode,
  { liveOnly }: { liveOnly: boolean },
) {
  const rows = await getDb(db)
    .select({ marker: occurrenceMarker })
    .from(entityIdentity)
    .innerJoin(auditLog, eq(auditLog.entityId, entityIdentity.id))
    .where(
      and(
        eq(entityIdentity.shortcode, taskId),
        eq(entityIdentity.kind, "task"),
        liveOnly ? notDeleted(entityIdentity) : undefined,
        eq(auditLog.entityKind, "task"),
        eq(auditLog.action, "create"),
      ),
    )
    .limit(2);
  return rows.length === 1
    ? (storedOccurrence.safeParse(rows[0]?.marker).data ?? null)
    : null;
}

/** The signed-in member confirmed Undo on the logged Task. */
export async function undoMaintenanceOccurrence(
  db: Database,
  taskId: TaskShortcode,
  actor: ActorContext,
) {
  const receipt = await findMaintenanceReceipt(db, taskId, { liveOnly: false });
  if (!receipt)
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This Task has no maintenance log to undo.",
    );
  return correctByEvidenceKey(
    db,
    { projectId: receipt.facts.projectId, taskId },
    receipt.evidenceKey,
    actor,
  );
}

/** Caller must independently authorize this exact correction. */
export async function correctMaintenanceOccurrence(
  db: OperationDb,
  rawInput: CorrectMaintenanceOccurrenceInput,
  actor: ActorContext,
): Promise<MaintenanceOccurrenceOut> {
  const input = correctMaintenanceOccurrenceInput.parse(rawInput);
  return correctByEvidenceKey(
    db,
    correctionIdentity(input),
    evidenceKeyOf(input.evidenceRef),
    actor,
  );
}

function correctByEvidenceKey(
  db: OperationDb,
  identity: ReturnType<typeof correctionIdentity>,
  evidenceKey: string,
  actor: ActorContext,
): Promise<MaintenanceOccurrenceOut> {
  const { projectId, taskId } = identity;
  return withTransactionOn(db, async (tx) => {
    // Generic removals take the gate before any payload row lock.
    await enterRemovalGate(tx);
    if (!(await lockOccurrence(tx, projectId, evidenceKey)))
      return held(projectId, "project_missing");
    const prior = await readOccurrence(tx, evidenceKey);
    if (
      prior.status !== "claimed" ||
      prior.taskId !== taskId ||
      prior.receipt.facts.projectId !== projectId
    )
      return held(projectId, "correction_unavailable");
    if (await isCorrected(tx, prior))
      return { status: "corrected", ...identity };

    const [row] = await tx
      .select({ id: task.id, snapshot: taskSnapshot })
      .from(task)
      .where(and(eq(task.id, prior.entityId), notDeleted(task)))
      .for("update");
    if (!row) return held(projectId, "task_changed", [taskId]);
    // Link and media writers take identity locks independently of the payload.
    const [owner] = await tx
      .select({ id: entityIdentity.id })
      .from(entityIdentity)
      .where(and(eq(entityIdentity.id, row.id), notDeleted(entityIdentity)))
      .for("update");
    if (!owner) return held(projectId, "task_changed", [taskId]);
    if (await hasDependencies(tx, row.id))
      return held(projectId, "task_has_dependencies", [taskId]);
    const audits = await tx
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityKind, "task"), eq(auditLog.entityId, row.id)),
      )
      .limit(2);
    if (
      audits.length !== 1 ||
      audits[0]?.id !== prior.auditId ||
      (await sha256CanonicalJson(z.json().parse(row.snapshot))) !==
        prior.receipt.creationSnapshot
    )
      return held(projectId, "task_changed", [taskId]);

    const removed = await deleteByPolicy(tx, {
      entity: "task",
      ids: [row.id],
      actor,
    });
    if (removed.deleted !== 1 || removed.ids.length !== 1)
      throw new Error(
        "Maintenance correction did not remove exactly its own Task",
      );
    await attachAuditMarker(tx, row.id, "delete", correctionField, evidenceKey);
    return { status: "corrected", ...identity };
  });
}
