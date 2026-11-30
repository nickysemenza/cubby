import type { ActivityExecutor } from "@cubby/schemas/activity";
import {
  executionWaitReason,
  type ExecutionWaitReason,
} from "@cubby/schemas/execution";
import type { ImageId, ImageJobId, DeviceId } from "@cubby/schemas/identifiers";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { askState } from "@cubby/schemas/kernel/machinery";
import { and, count, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  textArrayParam,
  columnArrayParam,
} from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  getDb,
  unwrapDb,
  withTransaction,
  withTransactionOn,
  isTransaction,
} from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  imageProcessingJob,
  imageProcessingSubmission,
  imageProcessingSubmissionJob,
} from "~/server/db/image-processing-schema";
import { image } from "~/server/db/schema";
import { getDeviceParticipation } from "~/server/domains/device/repo/device-participation";
import { appendExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipt-write";
import { latestImageExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipts";

import { bringCloudImagePassesForward } from "./image-asks";
import { ringDeviceWorkAt } from "./image-processing-ring";

export async function recordImageProcessingEvent(
  db: Database | DrizzleTransaction,
  input: {
    jobId: ImageJobId;
    eventKey: string;
    event: string;
    attempt?: number;
    level?: "info" | "error" | "debug";
    source?: "server" | "cloud" | "device";
    details?: unknown;
  },
) {
  const dbc = unwrapDb(db);
  await dbc.execute(sql`INSERT INTO "ImageProcessingEvent" ("jobId", "eventKey", event, attempt, level, source, details)
 SELECT id, ${input.eventKey}, ${input.event}, ${input.attempt ?? null}, ${input.level ?? "info"}, ${input.source ?? "server"}, ${JSON.stringify(input.details ?? null)}::jsonb
 FROM "ImageProcessingJob" WHERE (id = ${input.jobId}::uuid OR "askId"=${input.jobId}::uuid) ON CONFLICT DO NOTHING`);
}

/** One committed event of the attempt the job names now; outside any caller transaction. */
async function recordAttemptEvent(
  db: Database,
  attemptId: string,
  step: "start" | "request",
) {
  await unwrapDb(db)
    .execute(sql`INSERT INTO "ImageProcessingEvent" ("jobId", "eventKey", event, level, source)
    SELECT id, ${`${attemptId}:${step}`}, ${`dispatch.${step}`}, ${"info"}, ${"server"}
    FROM "ImageProcessingJob" WHERE "attemptId" = ${attemptId}::uuid ON CONFLICT DO NOTHING`);
}

/**
 * Recorded as a cloud attempt is claimed, before anything can send: only an
 * attempt with this record can prove by a missing request that it sent nothing.
 */
export const recordImageAttemptStart = (db: Database, attemptId: string) =>
  recordAttemptEvent(db, attemptId, "start");

/** Recorded, and committed, just before a cloud attempt's provider request leaves. */
export const recordImageProviderRequest = (db: Database, attemptId: string) =>
  recordAttemptEvent(db, attemptId, "request");

/**
 * Lapsed cloud claims whose attempt provably sent nothing: the job still
 * names the attempt, which recorded its start and no provider request, and
 * has no usage. An attempt without a start record may have sent.
 */
export async function unsentCloudAttempts(
  db: Database,
  claims: readonly { id: string; token: string }[],
): Promise<Set<string>> {
  if (!claims.length) return new Set();
  const { rows } = await unwrapDb(db).execute<{ id: string }>(sql`
    SELECT c.id::text AS id FROM jsonb_to_recordset(${JSON.stringify(claims)}::jsonb) AS c(id uuid, token uuid)
    JOIN "ImageProcessingJob" j ON j."attemptId" = c.token
    WHERE EXISTS (SELECT 1 FROM "ImageProcessingEvent" e
        WHERE e."jobId" = j.id AND e."eventKey" = c.token::text || ${":start"})
      AND NOT EXISTS (SELECT 1 FROM "ImageProcessingEvent" e
        WHERE e."jobId" = j.id AND e."eventKey" = c.token::text || ${":request"})
      AND NOT EXISTS (SELECT 1 FROM "AiUsage" u
        WHERE u."jobKind" = ${"image_processing_attempt"} AND u."jobId" = c.token::text)`);
  return new Set(rows.map((row) => row.id));
}

type ImageEventPruneCursor = { occurredAt: string; id: string };

/** Walk the partial index and keep the timestamp's full precision in the cursor. */
export async function readImageEventPrunePage(
  db: Database,
  after: ImageEventPruneCursor | null,
  limit: number,
): Promise<{ ids: string[]; next: ImageEventPruneCursor | null }> {
  const { rows } = await unwrapDb(db).execute<ImageEventPruneCursor>(sql`
    SELECT e.id, to_char(e."occurredAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt"
    FROM "ImageProcessingEvent" e
    WHERE e.event <> 'image.answer' AND e."occurredAt" < now() - interval '30 days'
      ${after ? sql`AND (e."occurredAt", e.id) > (${after.occurredAt}::timestamp, ${after.id}::uuid)` : sql``}
    ORDER BY e."occurredAt", e.id LIMIT ${limit + 1}`);
  const candidates = rows.slice(0, limit);
  return {
    ids: candidates.map((row) => row.id),
    // Wrap after the last page so newly eligible rows behind the cursor get another turn.
    next: rows.length > limit ? (candidates.at(-1) ?? null) : null,
  };
}

/**
 * Deletes candidate events of terminal jobs older than 30 days.
 * Kept: each attempt's latest `execution.receipt` (the receipt
 * projection and the next append read only that row), `image.answer` rows and
 * any event bound as kernel evidence. A newer receipt is looked up within the
 * same job because an attempt's receipts are appended under its one job.
 */
export async function pruneImageProcessingEvents(
  db: Database,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  const { imageExecutionEvidence } =
    await import("~/server/domains/image-processing/module");
  const terminal = sql.join(
    (["ready", "skipped", "failed"] as const).map(
      (state) => sql`${imageProcessingJobState.enum[state]}`,
    ),
    sql`,`,
  );
  // The candidate read is outside the gate. Recheck every deletion predicate
  // and lock only eligible events inside the fenced publication. Lateral
  // lookups keep job and binding checks scoped to each candidate.
  await unwrapDb(db).execute(sql`
    WITH doomed AS (
      SELECT e.id FROM "ImageProcessingEvent" e
      JOIN LATERAL (
        SELECT 1 FROM "ImageProcessingJob" j
        WHERE j.id = e."jobId" AND j.state IN (${terminal})
        LIMIT 1
      ) terminal_job ON true
      LEFT JOIN LATERAL (
        SELECT true AS present FROM "EvidenceBinding" b
        WHERE b."factKind" = ${imageExecutionEvidence.kind} AND b."factId" = e.id::text
        LIMIT 1
      ) binding ON true
      WHERE e.id = ANY(${textArrayParam(ids)}::uuid[])
        AND e."occurredAt" < now() - interval '30 days'
        AND e.event <> 'image.answer'
        AND binding.present IS NULL
        AND (e.event <> 'execution.receipt' OR EXISTS (
          SELECT 1 FROM "ImageProcessingEvent" newer
          WHERE newer."jobId" = e."jobId" AND newer.event = 'execution.receipt'
            AND newer.details->>'id' = e.details->>'id'
            AND (newer."occurredAt", newer.id) > (e."occurredAt", e.id)))
      FOR UPDATE OF e SKIP LOCKED
    ) DELETE FROM "ImageProcessingEvent" e USING doomed d WHERE e.id = d.id`);
}

/**
 * An attempt exists only once something took the lease: an executor
 * (`assignImageProcessingExecutor`) or a failure that bumps the retry count.
 * The caller holds the job row lock, which serializes numbering. Returns the
 * attempt number, or null when `attemptId` already has a row.
 */
export async function appendInitialImageReceipt(
  db: Database | DrizzleTransaction,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    state: "running" | "failed" | "skipped";
    executor?: ActivityExecutor;
    userId?: string;
    diagnostics?: unknown;
    result?: unknown;
    error?: string;
  },
): Promise<number | null> {
  const dbc = unwrapDb(db);
  const receipt = latestImageExecutionReceipt(
    sql`(SELECT id FROM "ImageProcessingJob" WHERE id = ${input.jobId}::uuid OR "askId" = ${input.jobId}::uuid LIMIT 1)`,
    input.attemptId,
  );
  const [previous] = await dbc.select({ id: receipt.id }).from(receipt);
  if (previous) return null;
  const [job] = await dbc
    .update(imageProcessingJob)
    .set({ attempts: sql`${imageProcessingJob.attempts}+1` })
    .where(
      or(
        eq(imageProcessingJob.id, input.jobId),
        eq(imageProcessingJob.askId, input.jobId),
      ),
    )
    .returning();
  if (!job) return null;
  const [source] = await dbc
    .select({
      key: image.key,
      sha256: image.sha256,
      contentType: image.contentType,
    })
    .from(image)
    .where(eq(image.id, job.imageId));
  await appendExecutionReceipt(db, {
    id: input.attemptId,
    jobId: job.id,
    patch: {
      number: job.attempts,
      submissionId: job.submissionId,
      state: input.state,
      executor: input.executor ?? null,
      assignedUserId: input.userId ?? null,
      diagnostics: {
        sourceContentHash: job.sourceContentHash,
        sourceKey: source?.key,
        processorRevision: job.processorRevision,
        contentType: source?.contentType,
        ...z.record(z.string(), z.unknown()).parse(input.diagnostics ?? {}),
      },
      result: input.result ?? null,
      error: input.error ?? null,
      completedAt: input.state === "running" ? null : new Date().toISOString(),
    },
  });
  return job.attempts;
}

export async function assignImageProcessingExecutor(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    executor: ActivityExecutor;
    userId?: string;
    diagnostics?: unknown;
    /** Assign inside the caller's hand-off transaction rather than a new one. */
    sharedTransaction?: boolean;
  },
): Promise<boolean> {
  const client = getDb(db);
  return withTransactionOn(
    input.sharedTransaction && isTransaction(client) ? client : db,
    async (tx) => {
      const [job] = await tx
        .select({ id: imageProcessingJob.id })
        .from(imageProcessingJob)
        .where(
          and(
            or(
              eq(imageProcessingJob.id, input.jobId),
              eq(imageProcessingJob.askId, input.jobId),
            ),
            eq(imageProcessingJob.attemptId, input.attemptId),
            eq(imageProcessingJob.state, "pending"),
            // Wall time, not now(): a device hand-off assigns inside the
            // transaction that claimed, and now() stays at its start.
            sql`${imageProcessingJob.leaseUntil} > clock_timestamp()`,
          ),
        )
        .for("update");
      if (!job) return false;
      // Authoritative re-check: `dispatch()`'s socket-attachment cache can be up
      // to `PARTICIPATION_TTL_MS` stale, so a device that flipped `remotePaused`
      // or `automaticWork` off between hello and this assignment must still be
      // refused here, inside the transaction that grants the assignment.
      let executor = input.executor;
      if (executor.kind === "device" && executor.deviceId) {
        const participation = await getDeviceParticipation(
          tx,
          executor.deviceId,
        );
        if (
          participation &&
          (!participation.automaticWork || participation.remotePaused)
        )
          return false;
        if (participation) executor = { ...executor, name: participation.name };
      }
      // The conflict on the lease's attempt id makes a repeated call return false.
      const number = await appendInitialImageReceipt(tx, {
        jobId: input.jobId,
        attemptId: input.attemptId,
        state: "running",
        executor,
        userId: input.userId,
        diagnostics: input.diagnostics,
      });
      if (number === null) return false;
      await recordImageProcessingEvent(tx, {
        jobId: input.jobId,
        eventKey: `${input.attemptId}:assigned`,
        event: "execution.assigned",
        attempt: number,
        source: executor.kind,
        details: executor,
      });
      return true;
    },
  );
}

/** Whether the attempt went to this member's device. */
export async function findImageProcessingDeviceAssignment(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    deviceId: DeviceId;
    userId: string;
  },
): Promise<boolean> {
  const receipt = latestImageExecutionReceipt(
    sql`(SELECT (input->${"input"}->>${"receiptId"})::uuid FROM "Ask" WHERE id = ${input.jobId}::uuid)`,
    input.attemptId,
  );
  const [attempt] = await getDb(db)
    .select({ executor: receipt.executor, userId: receipt.assignedUserId })
    .from(receipt);
  return (
    attempt?.executor?.kind === "device" &&
    attempt.executor.deviceId === input.deviceId &&
    attempt.userId === input.userId
  );
}

export const createImageProcessingSubmission = (db: Database) =>
  insertAndReturn(db, imageProcessingSubmission, {});

/** Serializes membership with leasing so a reused job is never billed twice. */
export async function attachSubmissionJobs(
  db: Database,
  submissionId: string,
  ids: readonly ImageJobId[],
  existingIds: readonly ImageJobId[],
) {
  if (!ids.length) return;
  await withTransaction(db, async (tx) => {
    const jobs = await tx
      .select()
      .from(imageProcessingJob)
      .where(inArray(imageProcessingJob.id, [...ids]))
      .orderBy(imageProcessingJob.id)
      .for("update");
    for (const job of jobs) {
      const disposition = !existingIds.includes(job.id)
        ? "new"
        : job.state === "pending"
          ? "running"
          : "reused";
      await tx
        .insert(imageProcessingSubmissionJob)
        .values({
          submissionId,
          jobId: job.id,
          disposition,
          baselineAttempts: job.attempts,
        })
        .onConflictDoNothing();
      if (disposition === "new")
        await tx
          .update(imageProcessingJob)
          .set({ submissionId })
          .where(eq(imageProcessingJob.id, job.id));
    }
  });
}

export async function lockImageProcessingSubmissionSource(
  db: Database,
  imageId: ImageId,
): Promise<ImageJobId[]> {
  await getDb(db)
    .select({ id: image.id })
    .from(image)
    .where(eq(image.id, imageId))
    .for("update");
  return (
    await getDb(db)
      .select({ id: imageProcessingJob.id })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, imageId))
  ).map((row) => row.id);
}

/**
 * A typed wait (AI funding, provider capacity, a device preparing input)
 * never spends the failure budget: the lease is released with its stored wait
 * reason and the attempt is kept as released history.
 */
export async function deferImageProcessingJob(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    until: Date;
    reason: string;
    waitReason: ExecutionWaitReason;
  },
): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    const rows = await tx
      .update(imageProcessingJob)
      .set({
        lastError: input.reason,
        leaseUntil: null,
        runAt: input.until,
        waitReason: input.waitReason,
      })
      .where(
        and(
          or(
            eq(imageProcessingJob.id, input.jobId),
            eq(imageProcessingJob.askId, input.jobId),
          ),
          eq(imageProcessingJob.attemptId, input.attemptId),
          eq(imageProcessingJob.state, "pending"),
          sql`${imageProcessingJob.leaseUntil} > clock_timestamp()`,
        ),
      )
      .returning({ id: imageProcessingJob.id, lane: imageProcessingJob.lane });
    const [row] = rows;
    if (!row) return false;
    const { releaseExternalAsk } = await import("~/server/kernel/api");
    const found = await tx.execute<{ id: string; executor: string }>(
      sql`SELECT id,executor FROM "Ask" WHERE "claimToken"=${input.attemptId}::uuid`,
    );
    const held = found.rows[0];
    if (
      !held ||
      !(await releaseExternalAsk(
        databaseForTransaction(tx),
        { id: held.id, token: input.attemptId, executor: held.executor },
        input.until,
      ))
    )
      return false;
    // Parked device work waits out the deferral; the ring covers its end.
    if (row.lane === "device") await ringDeviceWorkAt(tx, input.until);
    const currentReceipt = latestImageExecutionReceipt(row.id, input.attemptId);
    const [receipt] = await tx
      .select({ id: currentReceipt.id })
      .from(currentReceipt);
    if (receipt)
      await appendExecutionReceipt(tx, {
        id: input.attemptId,
        jobId: input.jobId,
        patch: {
          state: "released",
          completedAt: new Date().toISOString(),
          error: input.reason,
        },
      });
    await recordImageProcessingEvent(tx, {
      jobId: input.jobId,
      eventKey: `${input.attemptId}:deferred`,
      event: "dispatch.deferred",
      level: "info",
      source: "server",
      details: { waitReason: input.waitReason, until: input.until },
    });
    return true;
  });
}

/**
 * A funding change ends image funding waits now; a source still without
 * funding defers the attempt again before spending.
 */
const fundingWaitingImageJobs = () =>
  and(
    eq(imageProcessingJob.state, "pending"),
    eq(
      imageProcessingJob.waitReason,
      executionWaitReason.enum.ai_funding_window,
    ),
    sql`${imageProcessingJob.runAt} > now()`,
  );

export async function countFundingWaitingImageJobs(db: Database) {
  const [row] = await getDb(db)
    .select({ n: count() })
    .from(imageProcessingJob)
    .where(fundingWaitingImageJobs());
  return row?.n ?? 0;
}

export async function wakeFundingWaitingImageJobs(db: Database) {
  return withTransaction(db, async (tx) => {
    const queued = sql`state = ${askState.enum.queued} AND "claimToken" IS NULL AND "cancelledAt" IS NULL`;
    const woken = await tx
      .update(imageProcessingJob)
      .set({ runAt: sql`now()` })
      .where(
        and(
          fundingWaitingImageJobs(),
          or(
            eq(imageProcessingJob.lane, "device"),
            and(
              isNull(imageProcessingJob.leaseUntil),
              or(
                isNull(imageProcessingJob.askId),
                sql`EXISTS (SELECT 1 FROM "Ask" WHERE id = ${imageProcessingJob.askId} AND ${queued})`,
              ),
            ),
          ),
        ),
      )
      .returning({
        askId: imageProcessingJob.askId,
        lane: imageProcessingJob.lane,
      });
    const cloudIds = woken.flatMap(({ askId, lane }) =>
      lane === "cloud" && askId ? [askId] : [],
    );
    if (cloudIds.length) {
      const { rows } = await tx.execute<{ id: string }>(sql`
        UPDATE "Ask" SET "availableAt" = least("availableAt", now()), "waitCause" = NULL
        WHERE id = ANY(${columnArrayParam(cloudIds)}) AND ${queued}
        RETURNING id`);
      await bringCloudImagePassesForward(
        databaseForTransaction(tx),
        rows.map(({ id }) => id),
        true,
      );
    }
    return woken.length;
  });
}
