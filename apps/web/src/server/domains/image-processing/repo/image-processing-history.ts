import type { ActivityExecutor } from "@cubby/schemas/activity";
import {
  executionWaitReason,
  type ExecutionWaitReason,
} from "@cubby/schemas/execution";
import type { ImageId, ImageJobId, DeviceId } from "@cubby/schemas/identifiers";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import {
  askState,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import { retryWithBackoff } from "@cubby/shared/retry";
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
import { imageExecutionEvidence } from "~/server/domains/image-processing/module";
import { appendExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipt-write";
import { latestImageExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipts";
import { findPgError, isHouseholdGateRefusal } from "~/server/errors/db-errors";
import { releaseExternalAsk } from "~/server/kernel/api";
import { HouseholdWriteBusyError, isPgDeadlock } from "~/server/kernel/gate";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { noteHouseholdMachineryParkedCause } from "~/server/machinery/client";

import {
  ringDeviceWorkAt,
  ringImageProcessingCompanionsAfterCommit,
} from "./image-processing-ring";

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

/** Replay a grouped retry through its existing submission receipt. */
export async function beginImageRetrySubmission(
  db: Database,
  operationId?: string,
) {
  if (!operationId)
    return {
      submission: await createImageProcessingSubmission(db),
      retried: null,
    };
  const q = getDb(db);
  const [created] = await q
    .insert(imageProcessingSubmission)
    .values({ id: operationId })
    .onConflictDoNothing({ target: imageProcessingSubmission.id })
    .returning();
  if (created) return { submission: created, retried: null };
  const [submission] = await q
    .select()
    .from(imageProcessingSubmission)
    .where(eq(imageProcessingSubmission.id, operationId));
  if (!submission) throw new Error("Image retry submission is unavailable");
  const [result] = await q
    .select({ retried: count() })
    .from(imageProcessingSubmissionJob)
    .where(eq(imageProcessingSubmissionJob.submissionId, operationId));
  return { submission, retried: result?.retried ?? 0 };
}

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
    const existing = new Set(existingIds);
    if (!jobs.length) return;
    await tx
      .insert(imageProcessingSubmissionJob)
      .values(
        jobs.map((job) => ({
          submissionId,
          jobId: job.id,
          baselineAttempts: job.attempts,
          disposition: !existing.has(job.id)
            ? "new"
            : job.state === "pending"
              ? "running"
              : "reused",
        })),
      )
      .onConflictDoNothing();
    const fresh = jobs.filter(
      (job) => !existing.has(job.id) && job.submissionId !== submissionId,
    );
    if (fresh.length)
      await tx
        .update(imageProcessingJob)
        .set({ submissionId })
        .where(
          inArray(
            imageProcessingJob.id,
            fresh.map((job) => job.id),
          ),
        );
  });
}

export async function readImageSubmissionJobIds(
  db: Database,
  imageId: ImageId,
): Promise<ImageJobId[]> {
  return (
    await getDb(db)
      .select({ id: imageProcessingJob.id })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, imageId))
  ).map((row) => row.id);
}

const DEFER_GATE_RETRY_DELAYS_MS = [100, 250, 500, 1_000] as const;

function isTransientDeferGateError(error: unknown): boolean {
  return (
    error instanceof HouseholdWriteBusyError ||
    isHouseholdGateRefusal(error) ||
    findPgError(error)?.code === "55P03" ||
    isPgDeadlock(error)
  );
}

/**
 * A typed wait (AI funding, provider capacity, a device preparing input)
 * never spends the failure budget: the lease is released with its stored wait
 * reason and the attempt is kept as released history.
 *
 * Uses the canonical lock order (Ask first, then ImageProcessingJob) to match
 * completion and funding resets. When a funding reset bumped `Ask.wakeVersion`
 * after the claim/refusal, both Ask and ImageProcessingJob release immediately.
 */
export async function deferImageProcessingJob(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    until: Date;
    reason: string;
    waitReason: ExecutionWaitReason;
    waitCause?: KernelWaitCause;
    spendAttempt?: boolean;
    /** Ask.wakeVersion captured before the refusal so a racing funding reset releases immediately. */
    wakeVersion?: number;
  },
): Promise<boolean> {
  const parked =
    input.waitCause === "configuration" || input.waitCause === "rendition";
  const waitCause = parked
    ? input.waitCause
    : input.waitReason === "ai_funding_window"
      ? "funding"
      : input.waitReason;
  const run = () =>
    withTransaction(db, async (tx) => {
      // Canonical lock order: Ask first, then ImageProcessingJob.
      const found = await tx.execute<{
        id: string;
        executor: string;
        wakeVersion: number;
      }>(sql`
        SELECT a.id, a.executor, a."wakeVersion"
        FROM "Ask" a
        WHERE (a.id = ${input.jobId}::uuid
          OR a.id = (SELECT j."askId" FROM "ImageProcessingJob" j WHERE j.id = ${input.jobId}::uuid))
          AND a."claimToken" = ${input.attemptId}::uuid
          AND a.state IN (${askState.enum.queued}, ${askState.enum.sent}, ${askState.enum.unknown})
          AND a."cancelledAt" IS NULL
        ORDER BY a.id
        FOR UPDATE OF a`);
      const held = found.rows[0];
      if (!held || !held.executor) return { deferred: false, released: false };
      const [row] = await tx
        .select({
          id: imageProcessingJob.id,
          lane: imageProcessingJob.lane,
        })
        .from(imageProcessingJob)
        .where(
          and(
            or(
              eq(imageProcessingJob.id, input.jobId),
              eq(imageProcessingJob.askId, held.id),
            ),
            eq(imageProcessingJob.attemptId, input.attemptId),
            eq(imageProcessingJob.state, "pending"),
            sql`${imageProcessingJob.leaseUntil} > clock_timestamp()`,
          ),
        )
        .for("update");
      if (!row) return { deferred: false, released: false };
      const fundingReleased =
        waitCause === "funding" &&
        input.wakeVersion !== undefined &&
        held.wakeVersion !== input.wakeVersion;
      const runnerOwned = row.lane === "cloud";
      if (
        !(await releaseExternalAsk(
          databaseForTransaction(tx),
          { id: held.id, token: input.attemptId, executor: held.executor },
          fundingReleased
            ? {
                reason: input.reason,
                runnerOwned,
                spendAttempt: false,
              }
            : {
                availableAt: input.until,
                reason: input.reason,
                waitCause,
                runnerOwned,
                spendAttempt: input.spendAttempt,
              },
        ))
      )
        return { deferred: false, released: false };
      await tx
        .update(imageProcessingJob)
        .set({
          ...(!fundingReleased &&
            input.spendAttempt && {
              failures: sql`${imageProcessingJob.failures} + 1`,
            }),
          lastError: input.reason,
          leaseUntil: null,
          runAt: fundingReleased ? sql`now()` : input.until,
          waitReason: fundingReleased ? null : input.waitReason,
        })
        .where(eq(imageProcessingJob.id, row.id));
      // Parked device work waits out the deferral; the ring covers its end.
      if (!fundingReleased && parked)
        await tx.execute(
          sql`UPDATE "Ask" SET "availableAt"='infinity'::timestamp WHERE id=${held.id}::uuid`,
        );
      if (fundingReleased) {
        if (row.lane === "device")
          await ringImageProcessingCompanionsAfterCommit(tx);
        else await wakeAfterCommit(databaseForTransaction(tx));
      } else if (!parked && row.lane === "device") {
        await ringDeviceWorkAt(tx, input.until);
      }
      const currentReceipt = latestImageExecutionReceipt(
        row.id,
        input.attemptId,
      );
      const [receipt] = await tx
        .select({ id: currentReceipt.id })
        .from(currentReceipt);
      if (receipt)
        await appendExecutionReceipt(tx, {
          id: input.attemptId,
          jobId: row.id,
          patch: {
            state:
              !fundingReleased && input.spendAttempt ? "failed" : "released",
            completedAt: new Date().toISOString(),
            error: input.reason,
          },
        });
      await recordImageProcessingEvent(tx, {
        jobId: row.id,
        eventKey: `${input.attemptId}:deferred`,
        event: fundingReleased ? "dispatch.released" : "dispatch.deferred",
        level: "info",
        source: "server",
        details: fundingReleased
          ? {
              waitReason: input.waitReason,
              releasedByFundingReset: true,
            }
          : { waitReason: input.waitReason, until: input.until },
      });
      return { deferred: true, released: fundingReleased };
    });
  const outcome = isTransaction(getDb(db))
    ? await run()
    : await retryWithBackoff(run, {
        delayFor: (result, retryIndex) => {
          if (result.ok || !isTransientDeferGateError(result.error)) {
            return null;
          }
          const base = DEFER_GATE_RETRY_DELAYS_MS[retryIndex];
          return base === undefined
            ? null
            : Math.round(base * (0.8 + Math.random() * 0.4));
        },
      });
  if (
    outcome.deferred &&
    !outcome.released &&
    (parked || waitCause === "funding")
  ) {
    await noteHouseholdMachineryParkedCause(
      waitCause === "funding" ? "funding" : "probe",
    );
  }
  return outcome.deferred;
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

export async function wakeFundingWaitingImageJobs(
  db: Database,
  now = new Date(),
) {
  return withTransaction(db, async (tx) => {
    const queued = sql`state = ${askState.enum.queued} AND "claimToken" IS NULL AND "cancelledAt" IS NULL`;
    const available = sql`least(${now.toISOString()}::timestamp, now())`;
    // Canonical lock order: Ask first (ordered by id), then ImageProcessingJob (ordered by id).
    await tx.execute(sql`
      SELECT a.id FROM "Ask" a
      WHERE a.id IN (
        SELECT j."askId" FROM "ImageProcessingJob" j
        WHERE j.state = ${imageProcessingJobState.enum.pending}
          AND j."waitReason" = ${executionWaitReason.enum.ai_funding_window}
          AND j."askId" IS NOT NULL
      )
        AND a."cancelledAt" IS NULL
      ORDER BY a.id
      FOR UPDATE OF a`);
    const eligibleJobs = await tx
      .select({
        id: imageProcessingJob.id,
        askId: imageProcessingJob.askId,
        lane: imageProcessingJob.lane,
      })
      .from(imageProcessingJob)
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
      .orderBy(imageProcessingJob.id)
      .for("update");
    if (!eligibleJobs.length) return 0;
    const jobIds = eligibleJobs.map((row) => row.id);
    await tx
      .update(imageProcessingJob)
      .set({
        runAt: sql`least(${imageProcessingJob.runAt}, ${available})`,
        waitReason: null,
      })
      .where(inArray(imageProcessingJob.id, jobIds));
    // Release external Asks for BOTH cloud and device lanes so device pulls
    // pass the Ask availability check and are not stuck on the old deadline.
    const askIds = eligibleJobs.flatMap(({ askId }) => (askId ? [askId] : []));
    if (askIds.length) {
      await tx.execute(sql`
        UPDATE "Ask" SET "availableAt" = least("availableAt", ${available}),
          "waitCause" = NULL, "wakeVersion" = "wakeVersion" + 1,
          "updatedAt" = ${now.toISOString()}::timestamp
        WHERE id = ANY(${columnArrayParam(askIds)}) AND ${queued}`);
    }
    if (eligibleJobs.some(({ lane }) => lane === "device")) {
      await ringImageProcessingCompanionsAfterCommit(tx);
    }
    if (eligibleJobs.some(({ lane }) => lane === "cloud")) {
      await wakeAfterCommit(databaseForTransaction(tx));
    }
    return eligibleJobs.length;
  });
}
