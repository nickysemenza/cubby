import type { ActivityExecutor } from "@cubby/schemas/activity";
import {
  executionWaitReason,
  type ExecutionWaitReason,
} from "@cubby/schemas/execution";
import type { ImageId, ImageJobId, DeviceId } from "@cubby/schemas/identifiers";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { and, count, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import { getDeviceParticipation } from "~/domains/device/server/repo/device-participation";
import { appendExecutionReceipt } from "~/domains/image-processing/server/repo/execution-receipt-write";
import { latestImageExecutionReceipt } from "~/domains/image-processing/server/repo/execution-receipts";
import { retryWithBackoff } from "~/lib/retry";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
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
import {
  findPgError,
  isHouseholdGateRefusal,
  isPgDeadlock,
} from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";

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
 * projection and the next append read only that row) and `image.answer`
 * rows. A newer receipt is looked up within the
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
  // The candidate read is outside this transaction. Recheck every deletion
  // predicate and lock only eligible events. The lateral lookup keeps the job
  // check scoped to each candidate.
  await unwrapDb(db).execute(sql`
    WITH doomed AS (
      SELECT e.id FROM "ImageProcessingEvent" e
      JOIN LATERAL (
        SELECT 1 FROM "ImageProcessingJob" j
        WHERE j.id = e."jobId" AND j.state IN (${terminal})
        LIMIT 1
      ) terminal_job ON true
      WHERE e.id = ANY(${textArrayParam(ids)}::uuid[])
        AND e."occurredAt" < now() - interval '30 days'
        AND e.event <> 'image.answer'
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
    sql`(SELECT id FROM "ImageProcessingJob" WHERE id = ${input.jobId}::uuid OR "askId" = ${input.jobId}::uuid LIMIT 1)`,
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
  // A retired job and its replacement are one retried piece of work.
  const [result] = await q
    .select({
      retried: sql<number>`count(DISTINCT (${imageProcessingJob.imageId}, ${imageProcessingJob.kind}, ${imageProcessingJob.lane}))::int`,
    })
    .from(imageProcessingSubmissionJob)
    .innerJoin(
      imageProcessingJob,
      eq(imageProcessingJob.id, imageProcessingSubmissionJob.jobId),
    )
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

const IMAGE_GATE_RETRY_DELAYS_MS = [100, 250, 500, 1_000] as const;

function isTransientImageGateError(error: unknown): boolean {
  return (
    isHouseholdGateRefusal(error) ||
    findPgError(error)?.code === "55P03" ||
    isPgDeadlock(error)
  );
}

/**
 * Re-run an image-job transaction refused by a busy gate or lock. Inside a
 * caller's transaction it runs once.
 */
export async function retryImageGate<T>(
  db: Database,
  run: () => Promise<T>,
): Promise<T> {
  if (isTransaction(getDb(db))) return run();
  return retryWithBackoff(run, {
    delayFor: (result, retryIndex) => {
      const base = IMAGE_GATE_RETRY_DELAYS_MS[retryIndex];
      return result.ok ||
        base === undefined ||
        !isTransientImageGateError(result.error)
        ? null
        : Math.round(base * (0.8 + Math.random() * 0.4));
    },
  });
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
    /** A parked probe waits for its owning writer rather than a retry clock. */
    waitCause?: "configuration" | "rendition";
    spendAttempt?: boolean;
  },
): Promise<boolean> {
  const parked = input.waitCause !== undefined;
  const run = () =>
    withTransaction(db, async (tx) => {
      const [row] = await tx
        .select({
          id: imageProcessingJob.id,
          shortcode: imageProcessingJob.shortcode,
          imageId: imageProcessingJob.imageId,
          lane: imageProcessingJob.lane,
        })
        .from(imageProcessingJob)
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
        .for("update");
      if (!row) return false;
      await tx
        .update(imageProcessingJob)
        .set({
          ...(input.spendAttempt && {
            failures: sql`${imageProcessingJob.failures} + 1`,
          }),
          lastError: input.reason,
          leaseUntil: null,
          runAt: input.until,
          waitReason: input.waitReason,
        })
        .where(eq(imageProcessingJob.id, row.id));
      // Parked device work waits out the deferral; the ring covers its end.
      if (!parked && row.lane === "device")
        await ringDeviceWorkAt(tx, input.until);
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
            state: input.spendAttempt ? "failed" : "released",
            completedAt: new Date().toISOString(),
            error: input.reason,
          },
        });
      await recordImageProcessingEvent(tx, {
        jobId: row.id,
        eventKey: `${input.attemptId}:deferred`,
        event: "dispatch.deferred",
        level: "info",
        source: "server",
        details: { waitReason: input.waitReason, until: input.until },
      });
      const [source] = await tx
        .select({ shortcode: image.shortcode })
        .from(image)
        .where(eq(image.id, row.imageId));
      await recordChange(tx, {
        kind: "projection",
        categories: ["imageJob", "imageStatus"],
        ringFromBackground: true,
        changes: {
          imageJob: [row.shortcode],
          imageStatus: source ? [source.shortcode] : null,
        },
      });
      return true;
    });
  return retryImageGate(db, run);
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
    const available = sql`least(${now.toISOString()}::timestamp, now())`;
    const eligibleJobs = await tx
      .select({ id: imageProcessingJob.id, lane: imageProcessingJob.lane })
      .from(imageProcessingJob)
      .where(fundingWaitingImageJobs())
      .orderBy(imageProcessingJob.id)
      .for("update");
    if (!eligibleJobs.length) return 0;
    await tx
      .update(imageProcessingJob)
      .set({
        runAt: sql`least(${imageProcessingJob.runAt}, ${available})`,
        waitReason: null,
      })
      .where(
        inArray(
          imageProcessingJob.id,
          eligibleJobs.map((row) => row.id),
        ),
      );
    if (eligibleJobs.some(({ lane }) => lane === "device"))
      await ringImageProcessingCompanionsAfterCommit(tx);
    return eligibleJobs.length;
  });
}
