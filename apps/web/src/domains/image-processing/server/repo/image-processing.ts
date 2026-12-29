import type { AiAnalysisRuntime } from "@cubby/schemas/ai";
import { entitySchema } from "@cubby/schemas/entity";
import {
  parseEntityId,
  type ImageId,
  type ImageJobId,
  type DeviceId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { ImageStatus } from "@cubby/schemas/image";
import {
  IMAGE_IDENTIFICATION_MODEL,
  IMAGE_IDENTIFICATION_PROMPT_REVISION,
  IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
  type ImageIdentificationResult,
} from "@cubby/schemas/image-identification";
import {
  imageDescriptionResult,
  imageDescriptionAnalysis,
  selectImageDescription,
  type ImageDescriptionResult,
  imageProcessingSource,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import type {
  ImageProcessingCommand,
  ImageProcessingJobKind,
  ImageProcessingJobState,
  ImageProcessingTerminalResult as ImageProcessingResult,
} from "@cubby/schemas/image-processing";
import {
  productImagePurpose,
  type ImageRepresentations,
} from "@cubby/schemas/image-summary";
import { runTargetState } from "@cubby/schemas/purchase-import";
import { runStatus, VISIBLE_RUN_PURPOSES } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { refreshImageEvidence } from "~/domains/financial-transaction/server/repo/spending-predictions";
import { appendExecutionReceipt } from "~/domains/image-processing/server/repo/execution-receipt-write";
import { latestImageExecutionReceipt } from "~/domains/image-processing/server/repo/execution-receipts";
import {
  imageRepresentationRowsSql,
  imageRepresentationRow,
  imageRepresentationsFromRows,
} from "~/domains/image-processing/server/repo/image-representations";
import {
  CLOUD_IMAGE_ATTEMPT_STARTED_EVENT,
  CLOUD_IMAGE_PROVIDER_REQUESTED_EVENT,
  cloudImageAttemptStartedKey,
  cloudImageProviderRequestedKey,
  isCurrentPreferredImageDescription,
  parseImageDescriptionInputFingerprint,
  imageProcessingLane,
  compatibleSubjectLiftOutputs,
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
  cloudProcessorRevision,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import { readConfirmedDescription } from "~/domains/image/server/repo/image-description-read";
import { MAIL_UPLOAD_REASONS } from "~/domains/mail/server/repo/mail-attachment-uploads";
import { advancePhotoRunsForImageWithRepair } from "~/domains/photo-import/server/repo/run/photo-run-advance";
import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import { garmentDecisionFields } from "~/domains/product/server/repo/garment-evidence";
import { readImageWorkRequester } from "~/domains/run/server/repo/execution-context";
import type { DatabaseChanges } from "~/lib/doorbell";
import { enqueueFieldFillAfterCommit } from "~/server/ai/fields/repo/field-decisions";
import {
  generateImageKey,
  PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS,
} from "~/server/clients/s3";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  type ImageReadScope,
  imageScopeEmpty,
} from "~/server/db/computed/image-read-scope";
import {
  getDb,
  isTransaction,
  unwrapDb,
  withTransaction,
  withTransactionOn,
  withTransactionDatabase,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import {
  imageDerivative,
  imageProcessingEvent,
  imageProcessingOrphan,
  imageProcessingJob,
  imageProcessingSubmissionJob,
} from "~/server/db/image-processing-schema";
import {
  repositoryAfterCommit,
  repositoryParentDatabase,
} from "~/server/db/repository-access.boundary";
import { aiAnalysis, image, photoRunImage, run } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { WorkSupersededError } from "~/server/errors/work-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  findOrCreateWithShortcode,
  insertManyWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  hasDueCloudImageJobs,
  wakeCloudImageJobsAfterCommit,
} from "./cloud-image-wake";
import {
  imageJobClaimable,
  imageJobDisplayStateSql,
  imageJobDueAt,
  imageJobReference,
} from "./image-job-state";
import {
  appendInitialImageReceipt,
  attachSubmissionJobs,
  createImageProcessingSubmission,
  readImageSubmissionJobIds,
  recordImageProcessingEvent,
  retryImageGate,
} from "./image-processing-history";
import {
  ringDeviceWorkAt,
  ringImageProcessingCompanionsAfterCommit,
} from "./image-processing-ring";

/** Doorbell readers address records by shortcode, while workers hold storage UUIDs. */
async function imageProcessingRecordChanges(
  db: Database | DrizzleTransaction,
  input: {
    jobIds?: readonly (typeof imageProcessingJob.$inferSelect.id)[];
    statusImageIds?: readonly ImageId[];
    pictureImageIds?: readonly ImageId[];
  },
): Promise<{ categories: string[]; changes: DatabaseChanges }> {
  const dbc = unwrapDb(db);
  const categories: string[] = [];
  const changes: DatabaseChanges = {};

  const uniqueJobIds = [...new Set(input.jobIds ?? [])];
  if (uniqueJobIds.length > 0) {
    categories.push("imageJob");
    changes.imageJob =
      uniqueJobIds.length > 200
        ? null
        : (
            await dbc
              .select({ shortcode: imageProcessingJob.shortcode })
              .from(imageProcessingJob)
              .where(inArray(imageProcessingJob.id, uniqueJobIds))
          ).map((row) => row.shortcode);
  }

  const statusIds = [...new Set(input.statusImageIds ?? [])];
  const pictureIds = [...new Set(input.pictureImageIds ?? [])];
  const resolveImageIds = [
    ...new Set([
      ...(statusIds.length > 0 && statusIds.length <= 200 ? statusIds : []),
      ...(pictureIds.length > 0 && pictureIds.length <= 200 ? pictureIds : []),
    ]),
  ];
  const imageShortcodes =
    resolveImageIds.length > 0
      ? new Map(
          (
            await dbc
              .select({ id: image.id, shortcode: image.shortcode })
              .from(image)
              .where(inArray(image.id, resolveImageIds))
          ).map((row) => [row.id, row.shortcode]),
        )
      : new Map<string, string>();

  const shortcodesFor = (ids: readonly ImageId[]): string[] | null =>
    ids.length > 200
      ? null
      : ids.flatMap((id) => {
          const shortcode = imageShortcodes.get(id);
          return shortcode ? [shortcode] : [];
        });

  if (statusIds.length > 0) {
    categories.push("imageStatus");
    changes.imageStatus = shortcodesFor(statusIds);
  }
  if (pictureIds.length > 0) {
    categories.push("imagePicture");
    changes.imagePicture = shortcodesFor(pictureIds);
  }
  return { categories, changes };
}

/** Transient server failures use the same retry budget as device failures. */
export const SERVER_FAILURE_RETRYABLE = true;

/** Backoff for reported device failures. */
const IMAGE_BACKOFF = { baseMs: 30_000, maxMs: 24 * 60 * 60_000 };
const imageRetryDelayMs = (failures: number) =>
  Math.min(
    IMAGE_BACKOFF.maxMs,
    IMAGE_BACKOFF.baseMs * 2 ** Math.max(0, failures - 1),
  );

const negativeSubjectLiftReasons = ["no_subject", "not_suitable"] as const;

const currentImageProcessingProcessor = () =>
  or(
    isNull(imageProcessingJob.supersededAt),
    and(
      eq(imageProcessingJob.kind, "describe_image"),
      eq(
        imageProcessingJob.processorRevision,
        IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
      ),
    ),
  )!;

/**
 * Source types a device command can carry. Device work on any other type
 * (a GIF, say) is type-excluded: its command would fail validation on every
 * pull, so it settles as skipped instead of holding a lease forever.
 */
const DEVICE_SOURCE_TYPES = imageProcessingSource.shape.contentType.options;

const obsoleteImageProcessingSource = () => sql<boolean>`(
  ${image.deletedAt} IS NOT NULL OR ${image.status} <> ${ImageStatus.enum.UPLOADED}
  OR ${image.sha256} IS NULL OR ${image.sha256} <> ${imageProcessingJob.sourceContentHash}
  OR (${image.contentType} NOT IN (${sql.join(
    DEVICE_SOURCE_TYPES.map((type) => sql`${type}`),
    sql`, `,
  )}) AND ${imageProcessingJob.lane} = ${"device"})
)`;

type JobIdentity = {
  imageId: ImageId;
  kind: ImageProcessingJobKind;
  sourceContentHash: string;
  processorRevision: number;
  /** The Run that requested this job, when the caller has one. */
  runId?: RunId | null;
};

const REQUESTER_CANCELLED = "requester_cancelled";

const runCancelled = () =>
  or(
    eq(run.status, "cancelled"),
    inArray(run.failureCode, ["user_cancelled", "dispatch_aborted"]),
  );

const cancelledImageJob = () =>
  and(
    inArray(imageProcessingJob.state, ["failed", "skipped"]),
    eq(imageProcessingJob.lastError, REQUESTER_CANCELLED),
  );

function otherActivePhotoRequester(
  db: DrizzleClient | DrizzleTransaction,
  imageId: ImageId | typeof imageProcessingJob.imageId,
  requesterId: RunId | typeof imageProcessingJob.runId,
) {
  return db
    .select({ id: run.id })
    .from(photoRunImage)
    .innerJoin(run, eq(run.id, photoRunImage.runId))
    .where(
      and(
        eq(photoRunImage.imageId, imageId),
        ne(run.id, requesterId),
        eq(photoRunImage.state, runTargetState.enum.pending),
        notDeleted(photoRunImage),
        notDeleted(run),
        isNull(run.retiredAt),
        inArray(run.status, ACTIVE_RUN_STATUSES),
        sql`NOT coalesce(${runCancelled()}, false)`,
      ),
    )
    .orderBy(desc(eq(run.status, runStatus.enum.running)), asc(run.id))
    .limit(1);
}

/** Share the existing job and its lease with another live photo Run. */
export async function readClaimedImageRequester(
  db: Database,
  job: Pick<ClaimedImageProcessingJob, "id" | "imageId" | "runId">,
) {
  const owner = await readImageWorkRequester(db, job.runId);
  if (!owner.cancelled || !job.runId) return owner;
  const [current] = await getDb(db)
    .select({ runId: imageProcessingJob.runId })
    .from(imageProcessingJob)
    .where(eq(imageProcessingJob.id, job.id));
  if (current && current.runId !== job.runId)
    return readImageWorkRequester(db, current.runId);
  const [other] = await otherActivePhotoRequester(
    getDb(db),
    job.imageId,
    job.runId,
  );
  return other ? readImageWorkRequester(db, other.id) : owner;
}

export type ClaimedImageProcessingJob = {
  id: ImageJobId;
  /** Immutable ImageProcessingJob.id; the same as `id`. */
  receiptId: ImageJobId;
  imageId: ImageId;
  kind: ImageProcessingJobKind;
  sourceContentHash: string;
  processorRevision: number;
  attemptId: string;
  derivativeId: string | null;
  originalKey: string;
  originalContentType: string;
  derivativeKey: string | null;
  /** The Run that requested this job, when one was recorded at scheduling. */
  runId: RunId | null;
  /** Database-authoritative end of this attempt's presigned capabilities. */
  leaseExpiresAt: Date;
};

/**
 * Durably record that a cloud image attempt is about to issue a provider request.
 * Keyed directly by the immutable `receiptId` (ImageProcessingJob.id) and
 * `attemptId` so a token replacement on the job can never make the write affect 0 rows.
 */
export async function recordCloudImageProviderRequest(
  db: Database | DrizzleTransaction,
  input: {
    receiptId: ImageJobId;
    attemptId: string;
    provider?: string;
  },
): Promise<void> {
  const q = unwrapDb(db);
  const key = cloudImageProviderRequestedKey(input.attemptId);
  const { rows } = await q.execute<{ id: string }>(sql`
    INSERT INTO "ImageProcessingEvent" ("jobId", "eventKey", event, level, source, details)
    VALUES (
      ${input.receiptId}::uuid,
      ${key},
      ${CLOUD_IMAGE_PROVIDER_REQUESTED_EVENT},
      ${"info"},
      ${"cloud"},
      ${JSON.stringify({ attemptId: input.attemptId, provider: input.provider ?? null })}::jsonb
    )
    ON CONFLICT ("jobId", "eventKey") DO UPDATE
      SET "occurredAt" = "ImageProcessingEvent"."occurredAt"
    RETURNING id`);
  if (!rows.length) {
    throw new Error("Cloud image provider request marker was not persisted");
  }
}

async function isPreviousCloudAttemptUnsent(
  tx: DrizzleTransaction,
  candidate: {
    id: ImageJobId;
    lane: string;
    leaseUntil: Date | null;
    attemptId: string | null;
  },
  nextAttemptId: string,
): Promise<boolean> {
  if (
    candidate.lane !== "cloud" ||
    !candidate.leaseUntil ||
    !candidate.attemptId ||
    candidate.attemptId === nextAttemptId
  ) {
    return false;
  }
  const unsentCheck = await tx.execute<{ unsent: boolean }>(sql`
    SELECT (
      EXISTS (
        SELECT 1 FROM "ImageProcessingEvent" e
        WHERE e."jobId" = ${candidate.id}::uuid
          AND e.event = ${CLOUD_IMAGE_ATTEMPT_STARTED_EVENT}
          AND e."eventKey" = ${cloudImageAttemptStartedKey(candidate.attemptId)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM "ImageProcessingEvent" e
        WHERE e."jobId" = ${candidate.id}::uuid
          AND e.event = ${CLOUD_IMAGE_PROVIDER_REQUESTED_EVENT}
          AND e."eventKey" = ${cloudImageProviderRequestedKey(candidate.attemptId)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM "AiUsage" u
        WHERE u."jobKind" = 'image_processing_attempt'
          AND u."jobId" = ${candidate.attemptId}
      )
    ) AS unsent`);
  return unsentCheck.rows[0]?.unsent === true;
}

async function recordCloudImageAttemptStarted(
  tx: DrizzleTransaction,
  input: {
    receiptId: ImageJobId;
    attemptId: string;
    kind: string;
  },
): Promise<void> {
  const started = await tx.execute<{ id: string }>(sql`
    INSERT INTO "ImageProcessingEvent" ("jobId", "eventKey", event, level, source, details)
    VALUES (
      ${input.receiptId}::uuid,
      ${cloudImageAttemptStartedKey(input.attemptId)},
      ${CLOUD_IMAGE_ATTEMPT_STARTED_EVENT},
      ${"info"},
      ${"cloud"},
      ${JSON.stringify({ attemptId: input.attemptId, kind: input.kind })}::jsonb
    )
    ON CONFLICT ("jobId", "eventKey") DO UPDATE
      SET "occurredAt" = "ImageProcessingEvent"."occurredAt"
    RETURNING id`);
  if (!started.rows.length) {
    throw new Error("Cloud image attempt start marker was not persisted");
  }
}

/**
 * One image-processing transaction for a service-owned sequence of repo
 * steps; inside another, a savepoint. A device hand-off runs its claim,
 * assignment and release in one.
 */
export function withImageProcessingTransaction<T>(
  db: Database,
  operation: (transactionDb: Database) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, operation);
}

/** The source must be uploaded and verified before scheduling or analysis. */
/** Expected refusal when work is requested for an image whose upload has not been verified. */
export function imageNotProcessable(shortcode: string) {
  return createAppError(
    "IMAGE_PRECONDITION_FAILED",
    `Image ${shortcode} must be uploaded and integrity-verified before processing can be scheduled.`,
  );
}

export async function getUploadedImageProcessingSource(
  db: Database,
  imageId: ImageId,
  lock = false,
): Promise<{
  id: ImageId;
  shortcode: string;
  key: string;
  sha256: string;
  contentType: string;
} | null> {
  const query = getDb(db)
    .select({
      id: image.id,
      shortcode: image.shortcode,
      key: image.key,
      sha256: image.sha256,
      contentType: image.contentType,
      status: image.status,
    })
    .from(image)
    .where(and(eq(image.id, imageId), notDeleted(image)))
    .limit(1);
  const [source] = lock ? await query.for("update") : await query;
  if (!source || source.status !== "UPLOADED" || !source.sha256) return null;
  return {
    id: parseEntityId("image", source.id),
    shortcode: source.shortcode,
    key: source.key,
    sha256: source.sha256,
    contentType: source.contentType,
  };
}

export async function findCachedImageDescriptionAnalysis(
  db: Database,
  input: {
    imageId: ImageId;
    provider: string;
    model: string;
    promptVersion: string;
    resultSchemaRevision: number;
    inputFingerprint: string;
  },
): Promise<ImageDescriptionResult | null> {
  const [cached] = await getDb(db)
    .select({ result: aiAnalysis.result })
    .from(aiAnalysis)
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        eq(aiAnalysis.entityId, input.imageId),
        eq(aiAnalysis.feature, "image-description"),
        eq(aiAnalysis.provider, input.provider),
        eq(aiAnalysis.model, input.model),
        eq(aiAnalysis.promptVersion, input.promptVersion),
        eq(aiAnalysis.resultSchemaRevision, input.resultSchemaRevision),
        eq(aiAnalysis.inputFingerprint, input.inputFingerprint),
        notDeleted(aiAnalysis),
      ),
    )
    .limit(1);
  const parsed = imageDescriptionResult.safeParse(cached?.result);
  return parsed.success ? parsed.data : null;
}

/**
 * Create a unique durable job. The worker queue only wakes this row; retries
 * and completion are guarded by its attempt, not by message delivery count.
 */
export async function createImageProcessingJob(
  db: Database,
  input: JobIdentity & { derivativeId?: string | null },
  options: { replaceOutdated?: boolean } = {},
): Promise<ImageJobId | null> {
  return withTransaction(db, async (tx) => {
    const [liveImage] = await tx
      .select({ status: image.status, sha256: image.sha256 })
      .from(image)
      .where(and(eq(image.id, input.imageId), notDeleted(image)))
      .for("update");
    if (
      liveImage?.status !== "UPLOADED" ||
      liveImage.sha256 !== input.sourceContentHash
    )
      return null;

    // A finished job keeps its own answer; a new job runs the current processor.
    // An unfinished one is left alone: its next cloud claim moves to that
    // processor, and `ensureImageProcessingJob` replaces an outdated lift.
    if (options.replaceOutdated)
      await tx
        .update(imageProcessingJob)
        .set({ supersededAt: new Date() })
        .where(
          and(
            eq(imageProcessingJob.imageId, input.imageId),
            eq(imageProcessingJob.kind, input.kind),
            ne(imageProcessingJob.processorRevision, input.processorRevision),
            ne(imageProcessingJob.state, "pending"),
            isNull(imageProcessingJob.supersededAt),
            notDeleted(imageProcessingJob),
          ),
        );

    const job = await ensureImageProcessingJob(tx, {
      ...input,
      derivativeId: input.derivativeId ?? null,
      runId: input.runId ?? null,
    });
    return job.id;
  });
}

const retiringImageJobColumns = {
  id: imageProcessingJob.id,
  imageId: imageProcessingJob.imageId,
  attemptId: imageProcessingJob.attemptId,
  leaseUntil: imageProcessingJob.leaseUntil,
  derivativeId: imageProcessingJob.derivativeId,
  sourceContentHash: imageProcessingJob.sourceContentHash,
  processorRevision: imageProcessingJob.processorRevision,
};

type RetiringImageJob = Pick<
  typeof imageProcessingJob.$inferSelect,
  keyof typeof retiringImageJobColumns
>;

async function closeRunningImageReceipt(
  tx: DrizzleTransaction,
  jobId: ImageJobId,
  attemptId: string,
  reason: string,
) {
  const previous = latestImageExecutionReceipt(jobId, attemptId);
  const [running] = await tx
    .select({ id: previous.id })
    .from(previous)
    .where(eq(previous.state, "running"));
  if (running)
    await appendExecutionReceipt(tx, {
      id: attemptId,
      jobId,
      patch: {
        state: "released",
        completedAt: new Date().toISOString(),
        error: reason,
      },
    });
}

/** The owning job row is locked and its attempt is being permanently fenced. */
async function retireLockedImageAttempt(
  tx: DrizzleTransaction,
  job: RetiringImageJob,
  reason: string,
) {
  const { id, attemptId, leaseUntil, derivativeId } = job;
  if (!leaseUntil || !attemptId) return;
  await closeRunningImageReceipt(tx, id, attemptId, reason);
  if (!derivativeId) return;
  const [output] = await tx
    .select({ key: imageDerivative.key })
    .from(imageDerivative)
    .where(
      and(
        eq(imageDerivative.id, derivativeId),
        eq(imageDerivative.imageId, job.imageId),
        eq(imageDerivative.sourceContentHash, job.sourceContentHash),
        eq(imageDerivative.processorRevision, job.processorRevision),
        ne(imageDerivative.status, "ready"),
      ),
    )
    .for("update");
  if (output)
    await tx
      .insert(imageProcessingOrphan)
      .values({ key: output.key, attemptId, reason })
      .onConflictDoNothing();
}

async function supersedeImageJobsForChangedSource(
  tx: DrizzleTransaction,
  inputs: readonly JobIdentity[],
) {
  if (inputs.length === 0) return;
  const wanted = inputs.map((input) => ({
    imageId: input.imageId,
    kind: input.kind,
    hash: input.sourceContentHash,
    comparison:
      input.kind === "describe_image" &&
      imageProcessingLane(input) === "device",
  }));
  const jobs = await tx
    .select(retiringImageJobColumns)
    .from(imageProcessingJob)
    .where(
      and(
        notDeleted(imageProcessingJob),
        sql`EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb)
            AS w("imageId" uuid, kind text, hash text, comparison boolean)
          WHERE ${imageProcessingJob.imageId} = w."imageId"
            AND ${imageProcessingJob.sourceContentHash} <> w.hash
            AND (
              (NOT w.comparison
                AND ${imageProcessingJob.kind} = w.kind
                AND ${imageProcessingJob.supersededAt} IS NULL)
              OR
              (${eq(imageProcessingJob.lane, "device")}
                AND ${imageProcessingJob.state} = ${imageProcessingJobState.enum.pending})
            )
        )`,
      ),
    )
    .orderBy(asc(imageProcessingJob.id))
    .for("update");
  if (jobs.length === 0) return;
  const reason = "Image source content changed before processing";
  for (const job of jobs) await retireLockedImageAttempt(tx, job, reason);
  const pending = sql`${imageProcessingJob.state} = ${imageProcessingJobState.enum.pending}`;
  await tx
    .update(imageProcessingJob)
    .set({
      supersededAt: sql`coalesce(${imageProcessingJob.supersededAt}, now())`,
      leaseUntil: null,
      state: sql`CASE WHEN ${pending} THEN ${imageProcessingJobState.enum.skipped} ELSE ${imageProcessingJob.state} END`,
      completedAt: sql`CASE WHEN ${pending} THEN coalesce(${imageProcessingJob.completedAt}, now()) ELSE ${imageProcessingJob.completedAt} END`,
      lastError: sql`CASE WHEN ${pending} THEN coalesce(${imageProcessingJob.lastError}, ${reason}) ELSE ${imageProcessingJob.lastError} END`,
    })
    .where(
      sql`${imageProcessingJob.id} = ANY(${uuidArrayParam(jobs.map(({ id }) => id))})`,
    );
}

/**
 * {@link createImageProcessingJob} for many jobs at once: one image lock, one
 * supersede, one lookup and one multi-row insert however many images a write
 * verified. An explicit Apple comparison keeps the single-job path, and a lost
 * insert race falls back to it as well.
 */
export async function createImageProcessingJobs(
  db: Database,
  inputs: readonly JobIdentity[],
): Promise<ImageJobId[]> {
  if (inputs.length === 0) return [];
  return withTransaction(db, async (tx) => {
    const isComparison = (input: JobIdentity) =>
      input.kind === "describe_image" &&
      imageProcessingLane(input) === "device";
    const imageIds = [...new Set(inputs.map((input) => input.imageId))].sort();
    const live = await tx
      .select({ id: image.id, status: image.status, sha256: image.sha256 })
      .from(image)
      .where(and(inArray(image.id, imageIds), notDeleted(image)))
      .orderBy(asc(image.id))
      .for("update");
    const liveById = new Map(live.map((row) => [row.id, row]));
    const current = inputs.filter((input) => {
      const row = liveById.get(input.imageId);
      return (
        row?.status === "UPLOADED" && row.sha256 === input.sourceContentHash
      );
    });
    const batched = current.filter((input) => !isComparison(input));
    const jobIds: ImageJobId[] = [];
    if (batched.length > 0) {
      // Pending device attempts become unclaimable after a source change even
      // when the replacement batch asks only for cloud work.
      await supersedeImageJobsForChangedSource(tx, current);
      const existing = await tx
        .select({
          id: imageProcessingJob.id,
          imageId: imageProcessingJob.imageId,
          kind: imageProcessingJob.kind,
          sourceContentHash: imageProcessingJob.sourceContentHash,
          processorRevision: imageProcessingJob.processorRevision,
          state: imageProcessingJob.state,
          lane: imageProcessingJob.lane,
          lastError: imageProcessingJob.lastError,
        })
        .from(imageProcessingJob)
        .where(
          and(
            inArray(imageProcessingJob.imageId, imageIds),
            isNull(imageProcessingJob.supersededAt),
            notDeleted(imageProcessingJob),
          ),
        )
        .orderBy(asc(imageProcessingJob.id))
        .for("update");
      const identity = (row: {
        imageId: string;
        kind: string;
        sourceContentHash: string;
      }) => `${row.imageId}/${row.kind}/${row.sourceContentHash}`;
      const found = new Map(existing.map((row) => [identity(row), row]));
      const missing = batched.filter((input) => !found.has(identity(input)));
      let created: Array<{ id: string; state: string; lane: string }> = [];
      if (missing.length > 0) {
        try {
          created = await insertManyWithShortcode(
            tx,
            "imageJob",
            missing.map((input) => ({
              ...input,
              id: parseEntityId("imageJob", crypto.randomUUID()),
              derivativeId: null,
              runId: input.runId ?? null,
              lane: imageProcessingLane(input),
              supersededAt: null,
              state: "pending" as const,
            })),
          );
        } catch (error) {
          if (findPgError(error)?.code !== "23505") throw error;
          // A concurrent creator won one of the rows: settle each job alone.
          for (const input of missing) {
            const id = await createImageProcessingJob(
              databaseForTransaction(tx),
              input,
            );
            if (id) jobIds.push(id);
          }
        }
      }
      const rows = [
        ...batched.flatMap((input) => {
          const row = found.get(identity(input));
          return row ? [row] : [];
        }),
        ...created,
      ];
      await retainIndependentDemand(
        tx,
        batched.flatMap((input) => {
          const row = found.get(identity(input));
          return !input.runId && row?.state === "pending" ? [row.id] : [];
        }),
      );
      const cancelledByRequester = new Map<RunId | null, ImageJobId[]>();
      for (const input of batched) {
        const row = found.get(identity(input));
        if (row?.lastError !== REQUESTER_CANCELLED) continue;
        const requesterId = input.runId ?? null;
        const ids = cancelledByRequester.get(requesterId) ?? [];
        ids.push(row.id);
        cancelledByRequester.set(requesterId, ids);
      }
      const reopened = new Set<string>();
      for (const [requesterId, ids] of cancelledByRequester)
        for (const id of await reopenCancelledImageJobs(tx, ids, requesterId))
          reopened.add(id);
      const requested = new Set(batched.map(identity));
      const replaced = await replaceOutdatedSubjectLifts(tx, {
        jobIds: [...found].flatMap(([key, row]) =>
          requested.has(key) &&
          isOutdatedSubjectLift(row) &&
          (row.state === "pending" || reopened.has(row.id))
            ? [row.id]
            : [],
        ),
      });
      jobIds.push(
        ...rows.map((row) => {
          const id = parseEntityId("imageJob", String(row.id));
          return replaced.get(id) ?? id;
        }),
      );
      if (
        rows.some(
          (row) =>
            row.lane === "device" &&
            (row.state === "pending" || reopened.has(row.id)),
        )
      )
        await ringImageProcessingCompanionsAfterCommit(tx);
    }
    for (const input of current.filter(isComparison)) {
      const id = await createImageProcessingJob(
        databaseForTransaction(tx),
        input,
      );
      if (id) jobIds.push(id);
    }
    return jobIds;
  });
}

/**
 * The caller holds the Image lock while it finds or creates the current job.
 * An explicit Apple comparison keeps its own source and processor identity.
 */
async function ensureImageProcessingJob(
  db: Database | DrizzleTransaction,
  values: JobIdentity & {
    derivativeId: string | null;
    runId: RunId | null;
  },
) {
  return withTransactionOn(db, async (tx) => {
    const lane = imageProcessingLane(values);
    const comparison = values.kind === "describe_image" && lane === "device";
    await supersedeImageJobsForChangedSource(tx, [values]);
    const id = parseEntityId("imageJob", crypto.randomUUID());
    const { row } = await findOrCreateWithShortcode(tx, "imageJob", {
      lock: true,
      where: and(
        eq(imageProcessingJob.imageId, values.imageId),
        eq(imageProcessingJob.kind, values.kind),
        eq(imageProcessingJob.sourceContentHash, values.sourceContentHash),
        comparison
          ? eq(imageProcessingJob.processorRevision, values.processorRevision)
          : isNull(imageProcessingJob.supersededAt),
        notDeleted(imageProcessingJob),
      ),
      values: () => ({
        ...values,
        id,
        lane,
        supersededAt: comparison ? new Date() : null,
        state: "pending" as const,
      }),
    });
    if (!values.runId && row.runId && row.state === "pending")
      await retainIndependentDemand(tx, [row.id]);
    const reopened =
      row.lastError === REQUESTER_CANCELLED
        ? await reopenCancelledImageJobs(tx, [row.id], values.runId)
        : null;
    const open = row.state === "pending" || reopened?.has(row.id) === true;
    if (open && isOutdatedSubjectLift(row)) {
      const replaced = await replaceOutdatedSubjectLifts(tx, {
        jobIds: [row.id],
      });
      return { id: replaced.get(row.id) ?? row.id };
    }
    if (open && row.lane === "device")
      await ringImageProcessingCompanionsAfterCommit(tx);
    return { id: row.id };
  });
}

const isOutdatedSubjectLift = (
  job: Pick<
    typeof imageProcessingJob.$inferSelect,
    "kind" | "processorRevision"
  >,
) =>
  job.kind === "subject_lift" &&
  job.processorRevision < IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION;

/**
 * Move unfinished subject lifts from an earlier processor to fresh jobs on the
 * current one, returning each replacement by the job it replaced. A device
 * claims and completes only the current revision, so an earlier job left open
 * would wait forever. `limit` takes the oldest open ones; `jobIds` names jobs
 * the caller locked and wants run. Finished work is never picked up by itself,
 * and no ready cutout is touched.
 */
export async function replaceOutdatedSubjectLifts(
  db: Database | DrizzleTransaction,
  scope:
    | { limit: number }
    | { jobIds: readonly ImageJobId[]; submissionId?: string },
): Promise<Map<ImageJobId, ImageJobId>> {
  if ("jobIds" in scope && !scope.jobIds.length) return new Map();
  return withTransactionOn(db, async (tx) => {
    const reason = "Subject lift processor was replaced";
    const outdated = tx
      .select({
        id: imageProcessingJob.id,
        imageId: imageProcessingJob.imageId,
        sourceContentHash: imageProcessingJob.sourceContentHash,
        attemptId: imageProcessingJob.attemptId,
        leaseUntil: imageProcessingJob.leaseUntil,
        lastError: imageProcessingJob.lastError,
        runId: imageProcessingJob.runId,
        submissionId: imageProcessingJob.submissionId,
      })
      .from(imageProcessingJob)
      .innerJoin(image, claimableImageSource())
      .where(
        and(
          eq(imageProcessingJob.kind, "subject_lift"),
          lt(
            imageProcessingJob.processorRevision,
            IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
          ),
          isNull(imageProcessingJob.supersededAt),
          notDeleted(imageProcessingJob),
          "jobIds" in scope
            ? inArray(imageProcessingJob.id, [...scope.jobIds])
            : eq(imageProcessingJob.state, "pending"),
        ),
      )
      .orderBy(asc(imageProcessingJob.createdAt), asc(imageProcessingJob.id));
    const lock = { of: [imageProcessingJob, image] };
    const jobs =
      "limit" in scope
        ? await outdated
            .limit(scope.limit)
            .for("update", { ...lock, skipLocked: true })
        : await outdated.for("update", lock);
    if (!jobs.length) return new Map();
    for (const job of jobs)
      if (job.attemptId && job.leaseUntil)
        await releaseImageProcessingLease(databaseForTransaction(tx), {
          jobId: job.id,
          attemptId: job.attemptId,
          reason,
          event: "execution.released",
        });
    const ids = jobs.map((job) => job.id);
    await tx
      .update(imageProcessingJob)
      .set({
        state: sql`CASE WHEN ${imageProcessingJob.state} = ${imageProcessingJobState.enum.pending} THEN ${imageProcessingJobState.enum.skipped} ELSE ${imageProcessingJob.state} END`,
        completedAt: sql`coalesce(${imageProcessingJob.completedAt}, now())`,
        lastError: sql`coalesce(${imageProcessingJob.lastError}, ${reason})`,
        waitReason: null,
        supersededAt: new Date(),
      })
      .where(inArray(imageProcessingJob.id, ids));
    await tx
      .update(imageDerivative)
      .set({ status: "skipped", failureReason: reason })
      .from(imageProcessingJob)
      .where(
        and(
          inArray(imageProcessingJob.id, ids),
          eq(imageDerivative.id, imageProcessingJob.derivativeId),
          eq(
            imageDerivative.processorRevision,
            imageProcessingJob.processorRevision,
          ),
          eq(imageDerivative.status, "pending"),
        ),
      );
    // The claim creates the current revision's derivative and output key.
    const created = await insertManyWithShortcode(
      tx,
      "imageJob",
      jobs.map((job) => ({
        id: parseEntityId("imageJob", crypto.randomUUID()),
        imageId: job.imageId,
        kind: "subject_lift" as const,
        sourceContentHash: job.sourceContentHash,
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
        lane: "device" as const,
        derivativeId: null,
        runId: job.lastError === REQUESTER_CANCELLED ? null : job.runId,
        submissionId:
          ("jobIds" in scope ? scope.submissionId : undefined) ??
          job.submissionId,
        supersededAt: null,
        state: "pending" as const,
      })),
    );
    const replacements = new Map<ImageJobId, ImageJobId>();
    for (const [index, job] of jobs.entries()) {
      const replacement = created[index];
      if (!replacement) throw new Error("Subject lift was not replaced");
      replacements.set(job.id, parseEntityId("imageJob", replacement.id));
    }
    // Every submission that asked for the lift follows it to its new job, whose
    // attempts start again, and keeps the retired one as history.
    const memberships = await tx
      .select({
        submissionId: imageProcessingSubmissionJob.submissionId,
        jobId: imageProcessingSubmissionJob.jobId,
        disposition: imageProcessingSubmissionJob.disposition,
      })
      .from(imageProcessingSubmissionJob)
      .where(inArray(imageProcessingSubmissionJob.jobId, ids));
    const moved = memberships.flatMap((membership) => {
      const jobId = replacements.get(membership.jobId);
      return jobId ? [{ ...membership, jobId, baselineAttempts: 0 }] : [];
    });
    if (moved.length)
      await tx.insert(imageProcessingSubmissionJob).values(moved);
    const change = await imageProcessingRecordChanges(tx, {
      jobIds: [...ids, ...replacements.values()],
      statusImageIds: jobs.map((job) => parseEntityId("image", job.imageId)),
    });
    await recordChange(tx, {
      kind: "projection",
      ...change,
      ringFromBackground: true,
    });
    await ringImageProcessingCompanionsAfterCommit(tx);
    return replacements;
  });
}

// A catalog request survives cancellation of the Run that first requested the job.
async function retainIndependentDemand(
  tx: DrizzleTransaction,
  ids: ImageJobId[],
) {
  if (!ids.length) return;
  await tx
    .update(imageProcessingJob)
    .set({ runId: null })
    .where(
      and(
        inArray(imageProcessingJob.id, ids),
        isNotNull(imageProcessingJob.runId),
        eq(imageProcessingJob.state, "pending"),
      ),
    );
}

/** New demand can reuse the job identity after the previous requester stopped. */
async function reopenCancelledImageJobs(
  tx: DrizzleTransaction,
  ids: readonly ImageJobId[],
  requesterId: RunId | null,
) {
  if (!ids.length) return new Set<string>();
  const reopened = await tx
    .update(imageProcessingJob)
    .set({
      state: "pending",
      completedAt: null,
      attemptId: null,
      leaseUntil: null,
      runAt: sql`clock_timestamp()`,
      failures: 0,
      waitReason: null,
      lastError: null,
      result: null,
      runId: requesterId,
    })
    .where(
      and(
        inArray(imageProcessingJob.id, [...ids]),
        cancelledImageJob(),
        requesterId
          ? notExists(
              tx
                .select({ id: run.id })
                .from(run)
                .where(
                  and(eq(run.id, requesterId), notDeleted(run), runCancelled()),
                ),
            )
          : undefined,
      ),
    )
    .returning({ id: imageProcessingJob.id });
  return new Set<string>(reopened.map((row) => row.id));
}

export async function createTransparentDerivativeAndJob(
  db: Database,
  input: {
    imageId: ImageId;
    sourceContentHash: string;
    key: string;
    /** The Run that requested this job, when the caller has one. */
    runId?: RunId | null;
  },
): Promise<{ derivativeId: string; jobId: ImageJobId } | null> {
  return await withTransaction(db, async (tx) => {
    const [liveImage] = await tx
      .select({ id: image.id, status: image.status, sha256: image.sha256 })
      .from(image)
      .where(and(eq(image.id, input.imageId), notDeleted(image)))
      .for("update");
    if (
      !liveImage ||
      liveImage.status !== "UPLOADED" ||
      liveImage.sha256 !== input.sourceContentHash
    )
      return null;

    await tx
      .insert(imageDerivative)
      .values({
        imageId: input.imageId,
        purpose: "transparent",
        status: "pending",
        key: input.key,
        sourceContentHash: input.sourceContentHash,
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
      })
      .onConflictDoNothing();
    const [derivative] = await tx
      .select({
        id: imageDerivative.id,
        status: imageDerivative.status,
        failureReason: imageDerivative.failureReason,
      })
      .from(imageDerivative)
      .where(
        and(
          eq(imageDerivative.imageId, input.imageId),
          eq(imageDerivative.purpose, "transparent"),
          eq(imageDerivative.sourceContentHash, input.sourceContentHash),
          eq(
            imageDerivative.processorRevision,
            IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
          ),
        ),
      )
      .limit(1);
    if (!derivative) throw new Error("Image derivative was not persisted");

    const job = await ensureImageProcessingJob(tx, {
      imageId: input.imageId,
      derivativeId: derivative.id,
      kind: "subject_lift",
      sourceContentHash: input.sourceContentHash,
      processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
      runId: input.runId ?? null,
    });
    return { derivativeId: derivative.id, jobId: job.id };
  });
}

/**
 * Stop a cancelled Run's exclusive work in one batch. The drain also uses
 * this for jobs left behind by older cancels and uploads racing cancellation.
 */
export async function retireCancelledImageProcessingJobs(
  db: Database | DrizzleTransaction,
  scope:
    | { runId: RunId }
    | { lane: "cloud" | "device" }
    | { jobId: ImageJobId; attemptId: string },
): Promise<number> {
  return withTransactionOn(db, async (tx) => {
    const exclusive = and(
      // After send, the original lease owns settlement even if its Run stops.
      sql`NOT EXISTS (SELECT 1 FROM "ImageProcessingEvent" sent
        WHERE sent."jobId" = ${imageProcessingJob.id}
          AND sent."eventKey" = ${imageProcessingJob.attemptId} || ${cloudImageProviderRequestedKey("")}
          AND sent.event = ${CLOUD_IMAGE_PROVIDER_REQUESTED_EVENT})`,
      eq(imageProcessingJob.state, "pending"),
      notDeleted(imageProcessingJob),
      "runId" in scope
        ? or(
            eq(imageProcessingJob.runId, scope.runId),
            exists(
              tx
                .select({ id: photoRunImage.id })
                .from(photoRunImage)
                .where(
                  and(
                    eq(photoRunImage.runId, scope.runId),
                    eq(photoRunImage.imageId, imageProcessingJob.imageId),
                    eq(photoRunImage.state, runTargetState.enum.pending),
                    notDeleted(photoRunImage),
                  ),
                ),
            ),
          )
        : undefined,
      "lane" in scope ? eq(imageProcessingJob.lane, scope.lane) : undefined,
      "jobId" in scope
        ? and(
            imageJobReference(scope.jobId),
            eq(imageProcessingJob.attemptId, scope.attemptId),
          )
        : undefined,
      exists(
        tx
          .select({ id: run.id })
          .from(run)
          .where(
            and(
              eq(run.id, imageProcessingJob.runId),
              notDeleted(run),
              runCancelled(),
              "lane" in scope ? eq(run.purpose, "photo_inventory") : undefined,
            ),
          ),
      ),
      notExists(
        otherActivePhotoRequester(
          tx,
          imageProcessingJob.imageId,
          imageProcessingJob.runId,
        ),
      ),
    );
    const candidates = await tx
      .select(retiringImageJobColumns)
      .from(imageProcessingJob)
      .where(exclusive)
      .orderBy(asc(imageProcessingJob.id))
      .for("update", "lane" in scope ? { skipLocked: true } : {});
    if (!candidates.length) return 0;
    // Recheck demand after waiting for scheduling transactions that locked a job.
    const jobs = await tx
      .update(imageProcessingJob)
      .set({
        state: "skipped",
        completedAt: new Date(),
        leaseUntil: null,
        waitReason: null,
        lastError: REQUESTER_CANCELLED,
        result: null,
      })
      .where(
        and(
          exclusive,
          sql`${imageProcessingJob.id} = ANY(${uuidArrayParam(candidates.map(({ id }) => id))})`,
        ),
      )
      .returning({
        id: imageProcessingJob.id,
        imageId: imageProcessingJob.imageId,
      });
    if (!jobs.length) return 0;
    const ids = jobs.map(({ id }) => id);
    const retiredIds = new Set(ids);
    for (const job of candidates)
      if (retiredIds.has(job.id))
        await retireLockedImageAttempt(tx, job, REQUESTER_CANCELLED);
    await tx
      .update(imageDerivative)
      .set({ status: "skipped", failureReason: REQUESTER_CANCELLED })
      .from(imageProcessingJob)
      .where(
        and(
          sql`${imageProcessingJob.id} = ANY(${uuidArrayParam(ids)})`,
          eq(imageDerivative.id, imageProcessingJob.derivativeId),
          eq(
            imageDerivative.sourceContentHash,
            imageProcessingJob.sourceContentHash,
          ),
          eq(
            imageDerivative.processorRevision,
            imageProcessingJob.processorRevision,
          ),
          eq(imageDerivative.status, "pending"),
        ),
      );
    const change = await imageProcessingRecordChanges(tx, {
      jobIds: ids,
      statusImageIds: jobs.map(({ imageId }) => imageId),
    });
    await recordChange(tx, {
      kind: "projection",
      ...change,
      ringFromBackground: true,
    });
    return jobs.length;
  });
}

/**
 * Settle open work whose source image was removed or replaced, whose device
 * work has a type no device command carries, or whose processor revision was
 * superseded: the only moot endings image work has. `jobId` scopes it to one
 * row about to be claimed, and `lane` to that lane's due work; otherwise it
 * takes a bounded batch.
 */
export async function retireObsoleteImageProcessingJobs(
  db: Database,
  input: { jobId: ImageJobId } | { limit: number; lane?: "cloud" },
): Promise<number> {
  const dbc = getDb(db);
  return withTransactionOn(isTransaction(dbc) ? dbc : db, async (tx) => {
    const scoped = "jobId" in input;
    const obsolete = and(
      inArray(imageProcessingJob.state, ["pending", "failed"]),
      scoped ? imageJobReference(input.jobId) : undefined,
      !scoped && input.lane
        ? and(eq(imageProcessingJob.lane, input.lane), imageJobClaimable())
        : undefined,
      // includes-deleted: retire work whose source image was removed.
      sql`EXISTS (SELECT 1 FROM ${image} WHERE ${image.id}=${imageProcessingJob.imageId} AND (${obsoleteImageProcessingSource()} OR NOT ${currentImageProcessingProcessor()}))`,
    );
    const candidates = await tx
      .select(retiringImageJobColumns)
      .from(imageProcessingJob)
      .where(obsolete)
      .orderBy(asc(imageProcessingJob.id))
      .limit(scoped ? 1 : input.limit)
      .for("update");
    if (!candidates.length) return 0;
    const reason = "Image source, type or processor is obsolete";
    const jobs = await tx
      .update(imageProcessingJob)
      .set({
        state: "skipped",
        completedAt: new Date(),
        leaseUntil: null,
        lastError: sql`coalesce(${imageProcessingJob.lastError}, ${reason})`,
      })
      .where(
        and(
          obsolete,
          inArray(
            imageProcessingJob.id,
            candidates.map(({ id }) => id),
          ),
        ),
      )
      .returning({
        id: imageProcessingJob.id,
        imageId: imageProcessingJob.imageId,
      });
    if (!jobs.length) return 0;
    const ids = jobs.map(({ id }) => id);
    const retiredIds = new Set(ids);
    for (const job of candidates)
      if (retiredIds.has(job.id))
        await retireLockedImageAttempt(tx, job, reason);
    const change = await imageProcessingRecordChanges(tx, {
      jobIds: ids,
      statusImageIds: jobs.map(({ imageId }) => imageId),
    });
    await recordChange(tx, {
      kind: "projection",
      ...change,
      ringFromBackground: true,
    });
    return ids.length;
  });
}

/**
 * Give a subject lift whose output record disappeared a fresh pending
 * derivative instead of failing it; the claim then mints its output key.
 */
async function rebuildTransparentDerivative(
  tx: DrizzleTransaction,
  job: { imageId: ImageId; sourceContentHash: string },
  key: string,
) {
  const [created] = await tx
    .insert(imageDerivative)
    .values({
      imageId: parseEntityId("image", job.imageId),
      purpose: "transparent",
      status: "pending",
      key,
      sourceContentHash: job.sourceContentHash,
      processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
    })
    .onConflictDoNothing()
    .returning({
      id: imageDerivative.id,
      key: imageDerivative.key,
      status: imageDerivative.status,
    });
  if (created) return created;
  const [live] = await tx
    .select({
      id: imageDerivative.id,
      key: imageDerivative.key,
      status: imageDerivative.status,
    })
    .from(imageDerivative)
    .where(
      and(
        eq(imageDerivative.imageId, parseEntityId("image", job.imageId)),
        eq(imageDerivative.purpose, "transparent"),
        eq(imageDerivative.sourceContentHash, job.sourceContentHash),
        eq(
          imageDerivative.processorRevision,
          IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
        ),
      ),
    );
  if (!live) throw new Error("Transparent derivative was not rebuilt");
  return live;
}

/** One device hand-off transaction's bounded candidates and what it already handed off. */
export type DeviceImageClaimBatch = {
  candidateLimit: number;
  candidateIds?: ImageJobId[];
  handedOffIds: ImageJobId[];
  refusedIds: ImageJobId[];
  refusedKind?: ImageProcessingJobKind;
  subjectLiftFull?: boolean;
};

/**
 * Concurrent device pulls take turns, holding this lock until the transaction
 * that hands their batch over ends. A skip-locked pull would otherwise come back
 * empty and wait for the next ring while rows it could take sit locked.
 */
export async function lockDevicePulls(db: Database) {
  await getDb(db).execute(
    sql`SELECT set_config('transaction_timeout', '20000', true),
      set_config('lock_timeout', '2000', true),
      pg_advisory_xact_lock(hashtextextended('cubby:device-image-pull', 0))`,
  );
}

/** An active, member-visible Run's image work leads the claim order. */
const imageRunOwned = () =>
  sql<boolean>`(${imageProcessingJob.runId} IS NOT NULL AND EXISTS (
    SELECT 1 FROM "Run" r WHERE r.id = ${imageProcessingJob.runId}
      AND r.status = ${runStatus.enum.running}
      AND r.purpose IN (${sql.join(
        VISIBLE_RUN_PURPOSES.map((purpose) => sql`${purpose}`),
        sql`, `,
      )})
      AND ${notDeleted("r")}))`;

/** Throws `WorkSupersededError` once this attempt no longer holds a live lease on its row. */
export async function assertImageLeaseHeld(
  db: Database,
  claim: { id: ImageJobId; attemptId: string },
  lockForSend = false,
) {
  const lease = getDb(db)
    .select({ id: imageProcessingJob.id })
    .from(imageProcessingJob)
    .where(
      and(
        imageJobReference(claim.id),
        eq(imageProcessingJob.attemptId, claim.attemptId),
        eq(imageProcessingJob.state, "pending"),
        sql`${imageProcessingJob.leaseUntil} > clock_timestamp()`,
      ),
    );
  const [held] = lockForSend ? await lease.for("update") : await lease;
  if (!held) throw new WorkSupersededError();
}

/** Concurrent subject-lift leases across every device. */
const SUBJECT_LIFT_SLOTS = 4;
/**
 * Concurrent cloud image leases. Drains can share one isolate's 128 MB, and
 * each job holds several encoded copies of its photo while a provider answers.
 */
export const CLOUD_IMAGE_SLOTS = 4;

/** Live leases among pending jobs matching `where`, read at wall time. */
const liveImageLeases = (where: ReturnType<typeof sql>) =>
  sql<number>`(SELECT count(*)::int FROM "ImageProcessingJob" l
    WHERE l.state = ${imageProcessingJobState.enum.pending}
      AND l."leaseUntil" > clock_timestamp() AND ${where})`;

/**
 * What a cloud drain may still do: `due` counts exactly what a cloud claim
 * would take, so an unclaimable row never keeps a drain awake.
 */
export async function readCloudImageBacklog(db: Database): Promise<{
  due: number;
  live: number;
  nextDueAt: Date | null;
}> {
  const dueAt = imageJobDueAt();
  const [row] = await getDb(db)
    .select({
      due: sql<number>`count(*) FILTER (WHERE ${dueAt} <= clock_timestamp())::int`,
      live: liveImageLeases(sql`l.lane = ${"cloud"}`),
      nextDueAt:
        sql`min(${dueAt}) FILTER (WHERE ${dueAt} > clock_timestamp())`.mapWith(
          imageProcessingJob.runAt,
        ),
    })
    .from(imageProcessingJob)
    .innerJoin(image, claimableImageSource())
    .where(
      and(
        eq(imageProcessingJob.state, imageProcessingJobState.enum.pending),
        cloudDrainable(),
        currentImageProcessingProcessor(),
      ),
    );
  return row ?? { due: 0, live: 0, nextDueAt: null };
}

const cloudDrainable = () =>
  and(eq(imageProcessingJob.lane, "cloud"), notDeleted(imageProcessingJob));

/** The uploaded original a job was queued for, unchanged since. */
const claimableImageSource = () =>
  and(
    eq(image.id, imageProcessingJob.imageId),
    notDeleted(image),
    eq(image.status, "UPLOADED"),
    eq(image.sha256, imageProcessingJob.sourceContentHash),
  );

/**
 * Claim one job with a bounded lease. No HTTP path waits for device work.
 * Expired leases are safe to reclaim because every completion must echo
 * the row's attemptId; a reclaim counts as a failure, so a crash loop keeps
 * backing off and ends once its failure budget is spent.
 */
export async function claimImageProcessingJob(
  db: Database,
  input: {
    kinds: readonly ImageProcessingJobKind[];
    leaseMs: number;
    /** Claim only this row. */
    jobId?: ImageJobId;
    /**
     * Claim the next due cloud job: `run_first` leads with the descriptions an
     * active Run waits on, `oldest` takes whatever has been due longest.
     */
    cloudOrder?: "run_first" | "oldest";
    /**
     * A lease recovery reclaims only this lapsed attempt: once any executor
     * reclaimed or settled the row, its attempt changed and nothing is claimed.
     */
    attemptId?: string;
    /** Device pulls can execute only declared processor revisions, never cloud jobs. */
    processorRevisions?: readonly number[];
    /** A device pull prefers work whose last attempt ran on another device. */
    deviceId?: string;
    /** The batch shares its transaction and rings once before committing. */
    deviceBatch?: DeviceImageClaimBatch;
  },
): Promise<ClaimedImageProcessingJob | null> {
  const now = new Date();
  const client = getDb(db);
  return await withTransactionOn(
    input.deviceBatch && isTransaction(client) ? client : db,
    async (tx) => {
      if (input.jobId)
        await retireObsoleteImageProcessingJobs(databaseForTransaction(tx), {
          jobId: input.jobId,
        });
      // A retry prefers a different device than the one its last attempt ran
      // on. Within that preference, take the oldest eligible work first.
      const devicePull = input.processorRevisions !== undefined;
      const batch = input.deviceBatch;
      const liftLimited =
        batch && !batch.subjectLiftFull && input.kinds.includes("subject_lift");
      const ranOnThisDevice = input.deviceId
        ? sql<boolean>`coalesce((
            SELECT ${imageProcessingEvent.details}->'executor'->>'deviceId'
            FROM ${imageProcessingEvent}
            WHERE ${imageProcessingEvent.jobId} = ${imageProcessingJob.id}
              AND ${imageProcessingEvent.event} = ${"execution.receipt"}
              AND ${imageProcessingEvent.details}->>'id' = ${imageProcessingJob.attemptId}::text
            ORDER BY ${imageProcessingEvent.occurredAt} DESC, ${imageProcessingEvent.id} DESC
            LIMIT 1
          ) = ${input.deviceId}, false)`
        : undefined;
      const excludedIds = input.deviceBatch
        ? [...input.deviceBatch.handedOffIds, ...input.deviceBatch.refusedIds]
        : [];
      const candidates = (limit = 1, candidateIds?: readonly ImageJobId[]) =>
        tx
          .select({
            id: imageProcessingJob.id,
            shortcode: imageProcessingJob.shortcode,
            imageId: imageProcessingJob.imageId,
            kind: imageProcessingJob.kind,
            sourceContentHash: imageProcessingJob.sourceContentHash,
            processorRevision: imageProcessingJob.processorRevision,
            attemptId: imageProcessingJob.attemptId,
            attempts: imageProcessingJob.attempts,
            failures: imageProcessingJob.failures,
            leaseUntil: imageProcessingJob.leaseUntil,
            lane: imageProcessingJob.lane,
            derivativeId: imageProcessingJob.derivativeId,
            runAt: imageProcessingJob.runAt,
            runId: imageProcessingJob.runId,
            originalKey: image.key,
            originalContentType: image.contentType,
            imageShortcode: image.shortcode,
            derivativeKey: imageDerivative.key,
            derivativeStatus: imageDerivative.status,
            liftAvailable: liftLimited
              ? sql<boolean>`CASE WHEN ${imageProcessingJob.kind} = ${"subject_lift"}
                  THEN ${liveImageLeases(sql`l.kind = ${"subject_lift"}`)} < ${SUBJECT_LIFT_SLOTS} ELSE true END`
              : sql<boolean>`true`,
          })
          .from(imageProcessingJob)
          .innerJoin(image, claimableImageSource())
          .leftJoin(
            imageDerivative,
            and(eq(imageDerivative.id, imageProcessingJob.derivativeId)),
          )
          .where(
            and(
              input.jobId ? imageJobReference(input.jobId) : undefined,
              input.attemptId
                ? eq(imageProcessingJob.attemptId, input.attemptId)
                : undefined,
              excludedIds.length
                ? notInArray(imageProcessingJob.id, excludedIds)
                : undefined,
              candidateIds
                ? inArray(imageProcessingJob.id, [...candidateIds])
                : undefined,
              inArray(imageProcessingJob.kind, [...input.kinds]),
              imageJobClaimable(),
              currentImageProcessingProcessor(),
              devicePull ? eq(imageProcessingJob.lane, "device") : undefined,
              input.cloudOrder ? cloudDrainable() : undefined,
              batch?.subjectLiftFull
                ? ne(imageProcessingJob.kind, "subject_lift")
                : undefined,
              input.processorRevisions
                ? inArray(imageProcessingJob.processorRevision, [
                    ...input.processorRevisions,
                  ])
                : undefined,
            ),
          )
          .orderBy(
            ...(input.deviceBatch?.refusedKind
              ? [
                  asc(
                    eq(imageProcessingJob.kind, input.deviceBatch.refusedKind),
                  ),
                ]
              : []),
            ...(devicePull ? [desc(imageRunOwned())] : []),
            ...(ranOnThisDevice ? [asc(ranOnThisDevice)] : []),
            ...(input.cloudOrder === "run_first"
              ? [
                  desc(
                    sql`(${imageProcessingJob.kind} = ${"describe_image"} AND ${imageRunOwned()})`,
                  ),
                  desc(imageRunOwned()),
                ]
              : []),
            asc(devicePull ? imageProcessingJob.createdAt : imageJobDueAt()),
            asc(imageProcessingJob.id),
          )
          .limit(limit)
          // An exact-attempt recovery waits for the row instead of skipping it:
          // a skipped lapsed attempt would otherwise wait for the hourly cron.
          .for(
            "update",
            input.attemptId
              ? { of: [imageProcessingJob, image] }
              : { of: [imageProcessingJob, image], skipLocked: true },
          );
      let candidate: Awaited<ReturnType<typeof candidates>>[number] | undefined;
      if (
        batch &&
        batch.candidateLimit > 0 &&
        batch.candidateIds === undefined
      ) {
        // Rank once at household scale, then re-check the bounded identities for every claim.
        // The retry budget bounds the page even when output reservation refuses candidates.
        const ranked = await candidates(batch.candidateLimit);
        batch.candidateIds = ranked.map((job) => job.id);
        [candidate] = ranked;
      } else {
        [candidate] = await candidates(1, batch?.candidateIds);
      }
      if (!candidate) return null;
      if (batch && !candidate.liftAvailable) {
        // Skip further subject lifts in this batch once every slot is leased.
        batch.subjectLiftFull = true;
        batch.refusedIds.push(candidate.id);
        batch.candidateIds = undefined;
        return null;
      }
      const refuse = () => {
        if (batch) {
          batch.refusedIds.push(candidate.id);
          batch.refusedKind = candidate.kind;
          batch.candidateIds = undefined;
        }
        return null;
      };
      if (candidate.lane === "cloud") {
        // Cloud claims take turns counting the live cloud leases.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended('cubby:cloud-image-claim', 0))`,
        );
        const [busy] = await tx
          .execute<{ full: boolean }>(
            sql`SELECT ${liveImageLeases(sql`l.lane = ${"cloud"} AND l.id <> ${candidate.id}::uuid`)} >= ${CLOUD_IMAGE_SLOTS} AS full`,
          )
          .then((result) => result.rows);
        if (busy?.full) return refuse();
      }
      const { attemptId: previousAttemptId, leaseUntil: previousLease } =
        candidate;
      const attemptId = crypto.randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + input.leaseMs);
      // A cloud job queued before a processor change runs the current one, so
      // its result must be recorded, and adopted, under that revision.
      const processorRevision =
        (candidate.lane === "cloud"
          ? cloudProcessorRevision(candidate.kind)
          : null) ?? candidate.processorRevision;
      // A cloud attempt that provably never left the provider does not spend a failure on reclaim.
      const previousCloudUnsent = await isPreviousCloudAttemptUnsent(
        tx,
        candidate,
        attemptId,
      );
      const reclaimFailure = Boolean(previousLease) && !previousCloudUnsent;
      const expiredReason = "Background execution lease expired";
      if (
        reclaimFailure &&
        candidate.failures + 1 >= IMAGE_PROCESSING_MAX_FAILURES
      ) {
        // A crash loop that keeps losing its lease ends instead of reclaiming.
        await retireLockedImageAttempt(tx, candidate, expiredReason);
        await exhaustImageProcessingJob(tx, candidate);
        return refuse();
      }
      if (previousLease && previousAttemptId)
        await closeRunningImageReceipt(
          tx,
          candidate.id,
          previousAttemptId,
          expiredReason,
        );
      // A device lease can lapse while every device idles; the ring covers it.
      if (candidate.lane === "device" && !input.deviceBatch)
        await ringDeviceWorkAt(tx, leaseExpiresAt);
      let derivativeId = candidate.derivativeId;
      let derivativeKey = candidate.derivativeKey;
      let derivativeStatus = candidate.derivativeStatus;
      let withdrewReadyCutout = false;
      // Every lease gets a new server-chosen key. A late PUT authorized by an
      // earlier presigned URL can therefore never overwrite the next attempt.
      if (candidate.kind === "subject_lift") {
        derivativeKey = generateImageKey(
          `image-${candidate.imageId}-transparent.png`,
        );
        let needsNewKey = true;
        if (!candidate.derivativeKey) {
          const derivative = await rebuildTransparentDerivative(
            tx,
            candidate,
            derivativeKey,
          );
          derivativeId = derivative.id;
          derivativeStatus = derivative.status;
          needsNewKey = derivative.key !== derivativeKey;
        }
        if (candidate.derivativeKey)
          await tx
            .insert(imageProcessingOrphan)
            .values({
              key: candidate.derivativeKey,
              attemptId: previousAttemptId,
              reason: "Superseded image-processing output key",
            })
            .onConflictDoNothing();
        if (derivativeId && needsNewKey) {
          withdrewReadyCutout = derivativeStatus === "ready";
          await tx
            .update(imageDerivative)
            .set({ key: derivativeKey, status: "pending", failureReason: null })
            .where(eq(imageDerivative.id, derivativeId));
        }
      }
      await tx
        .update(imageProcessingJob)
        .set({
          attemptId,
          processorRevision,
          dispatchedAt: now,
          leaseUntil: leaseExpiresAt,
          waitReason: null,
          ...(derivativeId !== candidate.derivativeId ? { derivativeId } : {}),
          ...(reclaimFailure
            ? { failures: sql`${imageProcessingJob.failures} + 1` }
            : {}),
        })
        .where(eq(imageProcessingJob.id, candidate.id));
      // Write positive per-attempt-token start evidence in the same transaction
      // as the cloud claim so a failed marker write rolls back the claim too.
      if (candidate.lane === "cloud") {
        await recordCloudImageAttemptStarted(tx, {
          receiptId: candidate.id,
          attemptId,
          kind: candidate.kind,
        });
      }
      // Every claim changes the displayed job status (Pending → Leased), and
      // open image screens rely on this ring instead of polling.
      await recordChange(tx, {
        kind: "projection",
        categories: withdrewReadyCutout
          ? ["imageJob", "imageStatus", "imagePicture"]
          : ["imageJob", "imageStatus"],
        ringFromBackground: true,
        changes: {
          imageJob: [candidate.shortcode],
          imageStatus: [candidate.imageShortcode],
          ...(withdrewReadyCutout
            ? { imagePicture: [candidate.imageShortcode] }
            : {}),
        },
      });
      return {
        id: parseEntityId("imageJob", candidate.id),
        receiptId: parseEntityId("imageJob", candidate.id),
        imageId: parseEntityId("image", candidate.imageId),
        kind: candidate.kind,
        sourceContentHash: candidate.sourceContentHash,
        processorRevision,
        originalKey: candidate.originalKey,
        originalContentType: candidate.originalContentType,
        runId: candidate.runId,
        derivativeId,
        derivativeKey,
        attemptId,
        leaseExpiresAt,
      };
    },
  );
}

/**
 * Preparation may outlast an early lease. The transaction still owns the row locks, so unchanged
 * attempts can be re-armed together immediately before commit without counting another service.
 */
export async function finalizeCompanionImageLeases(
  db: Database,
  input: {
    claims: readonly ImageProcessingCommand[];
    deviceId: string;
    leaseMs: number;
  },
): Promise<Date> {
  const now = new Date();
  const expires = new Date(now.getTime() + input.leaseMs);
  if (!input.claims.length) return expires;
  const claims = requestedRows(
    input.claims,
    { jobId: "uuid", attemptId: "uuid" },
    "claims",
  );
  const renewed = await getDb(db)
    .update(imageProcessingJob)
    .set({ leaseUntil: expires })
    .where(
      and(
        eq(imageProcessingJob.state, "pending"),
        isNotNull(imageProcessingJob.leaseUntil),
        sql`${imageProcessingJob.id} = ANY(${uuidArrayParam(input.claims.map((claim) => claim.jobId))})`,
        sql`EXISTS (SELECT 1 FROM ${claims.from} WHERE claims."jobId" = ${imageProcessingJob.id} AND claims."attemptId" = ${imageProcessingJob.attemptId})`,
      ),
    )
    .returning({ id: imageProcessingJob.id });
  if (renewed.length !== input.claims.length)
    throw new Error(
      "Companion image batch lost a prepared lease before hand-off",
    );
  return expires;
}

/**
 * The attempt still owns its row: its id is unchanged and a lease is held. An
 * expired lease no newer claim replaced still belongs to it, so a late result is
 * adopted rather than dropped; a reclaim replaces the id atomically.
 */
const attemptOwnsLease = () => isNotNull(imageProcessingJob.leaseUntil);

const imageJobAttempt = (input: { jobId: ImageJobId; attemptId: string }) =>
  and(
    imageJobReference(input.jobId),
    eq(imageProcessingJob.attemptId, input.attemptId),
    eq(imageProcessingJob.state, "pending"),
    attemptOwnsLease(),
  );

/** Read the one output key bound to the current attempt before validating its bytes. */
export async function getLeasedImageProcessingOutputKey(
  db: Database,
  input: { jobId: ImageJobId; attemptId: string },
): Promise<string | null> {
  const row = await getDb(db)
    .select({ key: imageDerivative.key })
    .from(imageProcessingJob)
    .innerJoin(
      imageDerivative,
      and(eq(imageDerivative.id, imageProcessingJob.derivativeId)),
    )
    .where(imageJobAttempt(input))
    .limit(1);
  return row[0]?.key ?? null;
}

export async function getLeasedImageProcessingJobContext(
  db: Database,
  input: { jobId: ImageJobId; attemptId: string },
) {
  const receipt = latestImageExecutionReceipt(
    imageProcessingJob.id,
    input.attemptId,
  );
  const rows = await getDb(db)
    .select({
      imageId: imageProcessingJob.imageId,
      sourceShortcode: image.shortcode,
      sourceContentHash: imageProcessingJob.sourceContentHash,
      contentType: image.contentType,
      kind: imageProcessingJob.kind,
      processorRevision: imageProcessingJob.processorRevision,
      runId: imageProcessingJob.runId,
      inputKey: receipt.inputKey,
    })
    .from(imageProcessingJob)
    .innerJoinLateral(receipt, sql`true`)
    .innerJoin(
      image,
      and(
        eq(image.id, imageProcessingJob.imageId),
        notDeleted(image),
        eq(image.status, "UPLOADED"),
        eq(image.sha256, imageProcessingJob.sourceContentHash),
      ),
    )
    .where(imageJobAttempt(input))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Hand a claimed attempt back without counting it: the server could not hand
 * the work over, or a device let it go. `delayMs` keeps a hand-off that keeps
 * failing from spinning; the recorded cause stays on the row.
 */
export async function releaseImageProcessingLease(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    reason: string;
    delayMs?: number;
    event: "dispatch.released" | "execution.released";
    source?: "server" | "device";
  },
): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({
        id: imageProcessingJob.id,
        derivativeId: imageProcessingJob.derivativeId,
        lane: imageProcessingJob.lane,
        imageId: imageProcessingJob.imageId,
        kind: imageProcessingJob.kind,
      })
      .from(imageProcessingJob)
      .where(imageJobAttempt(input))
      .for("update");
    if (!job) return false;
    if (job.derivativeId) {
      const [output] = await tx
        .select({ key: imageDerivative.key })
        .from(imageDerivative)
        .where(eq(imageDerivative.id, job.derivativeId));
      if (output)
        await tx
          .insert(imageProcessingOrphan)
          .values({
            key: output.key,
            attemptId: input.attemptId,
            reason: input.reason,
          })
          .onConflictDoNothing();
    }
    const currentReceipt = latestImageExecutionReceipt(job.id, input.attemptId);
    const [receipt] = await tx
      .select({ id: currentReceipt.id })
      .from(currentReceipt);
    if (receipt)
      await appendExecutionReceipt(tx, {
        id: input.attemptId,
        jobId: job.id,
        patch: {
          state: "released",
          completedAt: new Date().toISOString(),
          error: input.reason,
        },
      });
    const runAt = new Date(Date.now() + (input.delayMs ?? 0));
    await tx
      .update(imageProcessingJob)
      .set({
        leaseUntil: null,
        waitReason: null,
        runAt: input.delayMs ? runAt : sql`clock_timestamp()`,
      })
      .where(imageJobReference(input.jobId));
    // The displayed status returns from Leased to Pending; rings replace polling.
    const releaseChange = await imageProcessingRecordChanges(tx, {
      jobIds: [job.id],
      statusImageIds: [parseEntityId("image", job.imageId)],
    });
    await recordChange(tx, {
      kind: "projection",
      ...releaseChange,
      ringFromBackground: true,
    });
    // Released device work goes to another companion: ring at once, or once
    // a delayed release comes due.
    if (job.lane === "device") {
      if (input.delayMs) await ringDeviceWorkAt(tx, runAt);
      else await ringImageProcessingCompanionsAfterCommit(tx);
    }
    await recordImageProcessingEvent(tx, {
      jobId: input.jobId,
      eventKey: `${input.attemptId}:released`,
      event: input.event,
      level: input.delayMs ? "error" : "info",
      source: input.source ?? "server",
      details: { reason: input.reason },
    });
    return true;
  });
}

/**
 * Retry now: an image's open jobs become due immediately, backoff cleared and
 * prior errors kept. Deterministic failures reopen only on this explicit retry.
 */
export async function retryImageProcessingNow(
  db: Database,
  options: {
    imageId?: ImageId;
    imageIds?: readonly ImageId[];
    submissionId?: string;
    kinds?: readonly ImageProcessingJobKind[];
  },
): Promise<string[]> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: imageProcessingJob.id,
        imageId: imageProcessingJob.imageId,
        kind: imageProcessingJob.kind,
        processorRevision: imageProcessingJob.processorRevision,
        attempts: imageProcessingJob.attempts,
      })
      .from(imageProcessingJob)
      .innerJoin(
        image,
        and(
          eq(image.id, imageProcessingJob.imageId),
          notDeleted(image),
          eq(image.sha256, imageProcessingJob.sourceContentHash),
        ),
      )
      .where(
        and(
          or(eq(imageProcessingJob.state, "failed"), cancelledImageJob()),
          isNull(imageProcessingJob.leaseUntil),
          options.imageIds
            ? inArray(imageProcessingJob.imageId, [...options.imageIds])
            : options.imageId
              ? eq(imageProcessingJob.imageId, options.imageId)
              : sql`false`,
          options.kinds
            ? inArray(imageProcessingJob.kind, [...options.kinds])
            : undefined,
          currentImageProcessingProcessor(),
        ),
      )
      .orderBy(asc(imageProcessingJob.id))
      .for("update", { skipLocked: true });
    if (!rows.length) return [];
    const replaced = await replaceOutdatedSubjectLifts(tx, {
      jobIds: rows.filter(isOutdatedSubjectLift).map((row) => row.id),
      submissionId: options.submissionId,
    });
    const retried = rows.flatMap((row) => {
      if (!isOutdatedSubjectLift(row)) return [row];
      const id = replaced.get(row.id);
      return id ? [{ ...row, id, attempts: 0 }] : [];
    });
    if (!retried.length) return [];
    const ids = retried.map((row) => row.id);
    await tx
      .update(imageProcessingJob)
      .set({
        state: "pending",
        completedAt: null,
        attemptId: null,
        runAt: sql`clock_timestamp()`,
        waitReason: null,
        failures: 0,
        runId: sql`CASE WHEN ${imageProcessingJob.lastError} = ${REQUESTER_CANCELLED} THEN NULL ELSE ${imageProcessingJob.runId} END`,
        ...(options.submissionId ? { submissionId: options.submissionId } : {}),
      })
      .where(inArray(imageProcessingJob.id, ids));
    if (options.submissionId)
      await tx
        .insert(imageProcessingSubmissionJob)
        .values(
          retried.map((row) => ({
            submissionId: options.submissionId!,
            jobId: row.id,
            disposition: "retry",
            baselineAttempts: row.attempts,
          })),
        )
        .onConflictDoNothing();
    await ringImageProcessingCompanionsAfterCommit(tx);
    const retryChange = await imageProcessingRecordChanges(tx, {
      jobIds: ids,
      statusImageIds: retried.map((row) => row.imageId),
    });
    await recordChange(tx, {
      kind: "projection",
      ...retryChange,
    });
    return ids;
  });
}

type DescriptionAnalysisIdentity = {
  provider: string;
  model: string;
  promptRevision: number;
  resultSchemaRevision: number;
  inputFingerprint: string;
};

/** Cloud decisions never enter the companion command/result protocol. */
type IdentificationCompletion = Omit<ImageProcessingResult, "outcome"> & {
  outcome:
    | {
        kind: "identify_image";
        status: "completed";
        identification: ImageIdentificationResult;
      }
    | {
        kind: "identify_image";
        status: "failed";
        retryable: boolean;
        reason: string;
      }
    | {
        kind: "identify_image";
        status: "skipped";
        reason: "unsupported_format" | "not_suitable" | "no_subject";
      };
};

type CompletionInput = {
  result: ImageProcessingResult | IdentificationCompletion;
  runtime?: AiAnalysisRuntime;
  verifiedDerivative?: {
    sha256: string;
    contentType: "image/png";
    width: number;
    height: number;
  };
  /** Analysis insertion and artifact adoption share the current-attempt fence. */
  appleAnalysis?: DescriptionAnalysisIdentity;
  cloudAnalysis?: DescriptionAnalysisIdentity;
  identificationAnalysis?: DescriptionAnalysisIdentity;
  /** A rejected output belongs to this verified attempt and is retired atomically. */
  orphanOutputKey?: string;
  /**
   * Which stored-object check failed, with the device claim beside the bytes
   * actually stored. The failed outcome replaces the claim on the job result.
   */
  outputCheck?: {
    failed: string[];
    claimed: {
      contentType: "image/png";
      sha256: string;
      width: number;
      height: number;
    };
    stored: {
      contentType: string | null;
      detectedContentType: string;
      sha256: string;
      width: number | null;
      height: number | null;
      transparency: boolean;
    };
  };
};

type CompletionJob = {
  id: ImageJobId;
  imageId: ImageId;
  derivativeId: string | null;
  kind: ImageProcessingJobKind;
  state: ImageProcessingJobState;
  attemptId: string | null;
  leaseValid: boolean;
  failures: number;
  lane: string;
  sourceContentHash: string;
  processorRevision: number;
  imageHash: string | null;
  imageStatus: string;
};

function canAdoptCompletion(
  job: CompletionJob | undefined,
  input: CompletionInput,
): job is CompletionJob {
  if (!job) return false;
  const outcome = input.result.outcome;
  const revisionMatches =
    (job.kind === "subject_lift" &&
      job.processorRevision === IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION) ||
    (job.kind === "identify_image" &&
      job.processorRevision === IMAGE_IDENTIFICATION_PROCESSOR_REVISION) ||
    (job.kind === "describe_image" &&
      (job.processorRevision === IMAGE_DESCRIPTION_PROCESSOR_REVISION ||
        job.processorRevision === IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION));
  const appleAnalysisMatches = input.appleAnalysis
    ? job.processorRevision === IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION &&
      outcome.status === "completed" &&
      outcome.kind === "describe_image"
    : !(
        job.processorRevision === IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION &&
        outcome.status === "completed"
      );
  return (
    job.kind === outcome.kind &&
    job.state === "pending" &&
    job.attemptId === input.result.attemptId &&
    job.leaseValid &&
    job.imageHash === job.sourceContentHash &&
    job.imageStatus === ImageStatus.enum.UPLOADED &&
    revisionMatches &&
    appleAnalysisMatches &&
    (outcome.kind !== "identify_image" ||
      outcome.status !== "completed" ||
      (input.identificationAnalysis?.model === IMAGE_IDENTIFICATION_MODEL &&
        input.identificationAnalysis.provider === "cloudflare" &&
        input.identificationAnalysis.promptRevision ===
          IMAGE_IDENTIFICATION_PROMPT_REVISION &&
        input.identificationAnalysis.resultSchemaRevision ===
          IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION))
  );
}

/** Four reported failures end retryable work. */
const IMAGE_PROCESSING_MAX_FAILURES = 4;

/**
 * Deterministic on-device model failure reasons (`structured_output_invalid`,
 * `guardrail_violation`) that fail identically on retries for the same image
 * and must terminate immediately as non-retryable.
 */
const NON_RETRYABLE_IMAGE_FAILURE_PREFIXES = [
  "structured_output_invalid",
  "guardrail_violation",
] as const;

function isNonRetryableImageFailureReason(reason: string): boolean {
  const normalized = reason.trim().toLowerCase();
  return NON_RETRYABLE_IMAGE_FAILURE_PREFIXES.some(
    (prefix) =>
      normalized === prefix ||
      normalized.startsWith(`${prefix}:`) ||
      normalized.startsWith(`${prefix} `),
  );
}

/**
 * Transient failures back off, up to `IMAGE_PROCESSING_MAX_FAILURES`. A
 * deterministic refusal, or work that kept failing, retains its evidence for
 * explicit retry rather than repeating the same operation.
 */
async function settleImageProcessingFailure(
  tx: DrizzleTransaction,
  job: CompletionJob,
  submitted: {
    reason: string;
    retryable: boolean;
    set: Partial<typeof imageProcessingJob.$inferInsert>;
  },
): Promise<void> {
  const failures = job.failures + 1;
  const input = {
    ...submitted,
    retryable:
      submitted.retryable &&
      !isNonRetryableImageFailureReason(submitted.reason) &&
      failures < IMAGE_PROCESSING_MAX_FAILURES,
  };
  const runAt = new Date(Date.now() + imageRetryDelayMs(failures));
  // The backoff ends while devices may idle; the ring covers it.
  if (input.retryable && job.lane === "device")
    await ringDeviceWorkAt(tx, runAt);
  await tx
    .update(imageProcessingJob)
    .set({
      ...input.set,
      state: input.retryable ? "pending" : "failed",
      completedAt: input.retryable ? null : new Date(),
      failures,
      runAt,
      leaseUntil: null,
      waitReason: null,
      lastError: input.reason,
    })
    .where(eq(imageProcessingJob.id, job.id));
  if (!input.retryable) await failPendingImageDerivative(tx, job, input.reason);
}

/** A job that spent its failure budget ends with its output failed. */
async function exhaustImageProcessingJob(
  tx: DrizzleTransaction,
  job: Pick<
    CompletionJob,
    "id" | "derivativeId" | "sourceContentHash" | "processorRevision"
  > & { shortcode: string; imageShortcode: string },
) {
  const reason = "attempts_exhausted";
  await tx
    .update(imageProcessingJob)
    .set({
      state: "failed",
      completedAt: new Date(),
      leaseUntil: null,
      waitReason: null,
      failures: sql`${imageProcessingJob.failures} + 1`,
      lastError: reason,
    })
    .where(eq(imageProcessingJob.id, job.id));
  await failPendingImageDerivative(tx, job, reason);
  await recordChange(tx, {
    kind: "projection",
    categories: ["imageJob", "imageStatus"],
    ringFromBackground: true,
    changes: { imageJob: [job.shortcode], imageStatus: [job.imageShortcode] },
  });
}

/** Settle the requested output without overwriting a usable cutout. */
async function failPendingImageDerivative(
  db: DrizzleClient | DrizzleTransaction,
  job: Pick<
    CompletionJob,
    "derivativeId" | "sourceContentHash" | "processorRevision"
  >,
  reason: string,
) {
  if (job.derivativeId)
    await db
      .update(imageDerivative)
      .set({ status: "failed", failureReason: reason })
      .where(
        and(
          eq(imageDerivative.id, job.derivativeId),
          eq(imageDerivative.sourceContentHash, job.sourceContentHash),
          eq(imageDerivative.processorRevision, job.processorRevision),
          ne(imageDerivative.status, "ready"),
        ),
      );
}

async function adoptFailedCompletion(
  tx: DrizzleTransaction,
  job: CompletionJob,
  input: CompletionInput,
): Promise<boolean> {
  const outcome = input.result.outcome;
  if (outcome.status !== "failed") return false;
  // The failed attempt keeps its id on the row so the retry can prefer
  // another device; its lease is gone, so it can no longer adopt.
  await settleImageProcessingFailure(tx, job, {
    reason: outcome.reason,
    retryable: outcome.retryable,
    set: { runtime: input.runtime ?? null, result: outcome },
  });
  if (input.orphanOutputKey)
    await tx
      .insert(imageProcessingOrphan)
      .values({
        key: input.orphanOutputKey,
        attemptId: input.result.attemptId,
        reason: outcome.reason,
      })
      .onConflictDoNothing();
  return true;
}

/**
 * A negative subject-lift result settles these exact source/processor inputs.
 * Other executor skips retain a deterministic failure for explicit retry.
 */
function reportedSkipAsFailure(input: CompletionInput): CompletionInput {
  const outcome = input.result.outcome;
  if (
    outcome.status === "failed" &&
    outcome.retryable &&
    isNonRetryableImageFailureReason(outcome.reason)
  ) {
    return {
      ...input,
      result: { ...input.result, outcome: { ...outcome, retryable: false } },
    };
  }
  if (outcome.status !== "skipped") return input;
  if (
    outcome.kind === "subject_lift" &&
    negativeSubjectLiftReasons.some((reason) => outcome.reason === reason)
  )
    return input;
  const failed = {
    status: "failed" as const,
    retryable: false,
    reason: outcome.reason,
  };
  return {
    ...input,
    result: { ...input.result, outcome: { ...failed, kind: outcome.kind } },
  };
}

async function adoptNegativeSubjectLiftCompletion(
  tx: DrizzleTransaction,
  job: CompletionJob,
  input: CompletionInput,
): Promise<boolean> {
  const outcome = input.result.outcome;
  if (
    outcome.kind !== "subject_lift" ||
    outcome.status !== "skipped" ||
    !negativeSubjectLiftReasons.some((reason) => outcome.reason === reason)
  )
    return false;
  if (job.derivativeId)
    await tx
      .update(imageDerivative)
      .set({
        status: "skipped",
        failureReason: outcome.reason,
        maskMetrics: outcome.maskMetrics ?? null,
      })
      .where(
        and(
          eq(imageDerivative.id, job.derivativeId),
          eq(imageDerivative.sourceContentHash, job.sourceContentHash),
          ne(imageDerivative.status, "ready"),
        ),
      );
  await tx
    .update(imageProcessingJob)
    .set({
      attemptId: null,
      runtime: input.runtime ?? null,
      result: outcome,
      state: "skipped",
      completedAt: sql`now()`,
      leaseUntil: null,
      failures: 0,
      lastError: outcome.reason,
    })
    .where(eq(imageProcessingJob.id, job.id));
  return true;
}

async function adoptSuccessfulCompletion(
  tx: DrizzleTransaction,
  job: CompletionJob,
  input: CompletionInput,
): Promise<boolean> {
  const outcome = input.result.outcome;
  if (outcome.status !== "completed") return false;
  if (outcome.kind === "subject_lift") {
    const verified = input.verifiedDerivative;
    if (!verified || !job.derivativeId) return false;
    await tx
      .update(imageDerivative)
      .set({
        status: "ready",
        contentType: verified.contentType,
        sha256: verified.sha256,
        width: verified.width,
        height: verified.height,
        failureReason: null,
        maskMetrics: outcome.maskMetrics ?? null,
      })
      .where(
        and(
          eq(imageDerivative.id, job.derivativeId),
          eq(imageDerivative.sourceContentHash, job.sourceContentHash),
        ),
      );
  }
  const analysis = input.appleAnalysis ?? input.cloudAnalysis;
  if (analysis && outcome.kind === "describe_image") {
    await insertDescriptionAnalysis(tx, {
      ...analysis,
      imageId: job.imageId,
      result: outcome.description,
      runtime: input.runtime,
    });
  }
  if (input.identificationAnalysis && outcome.kind === "identify_image") {
    const identification = input.identificationAnalysis;
    await tx
      .insert(aiAnalysis)
      .values({
        entityKind: "image",
        entityId: job.imageId,
        feature: "image-identification",
        provider: identification.provider,
        model: identification.model,
        promptVersion: String(identification.promptRevision),
        resultSchemaRevision: identification.resultSchemaRevision,
        inputFingerprint: identification.inputFingerprint,
        result: outcome.identification,
        runtime: input.runtime ?? null,
      })
      .onConflictDoNothing();
  }
  await tx
    .update(imageProcessingJob)
    .set({
      attemptId: null,
      runtime: input.runtime ?? null,
      result: outcome,
      state: "ready",
      completedAt: sql`now()`,
      leaseUntil: null,
      failures: 0,
      lastError: null,
    })
    .where(eq(imageProcessingJob.id, job.id));
  return true;
}

/**
 * Adopt a result only while its original bytes and lease still match. A
 * redelivered completion, expired lease, deleted image, or replaced upload is
 * a harmless stale result — its object stays in the orphan ledger for cleanup.
 */
async function applyImageCompletion(
  db: Database,
  reported: CompletionInput,
): Promise<{ adopted: boolean; orphanKey: string | null }> {
  const input = reportedSkipAsFailure(reported);
  let settledImageId: ImageId | null = null;
  const completion = await withTransaction(db, async (tx) => {
    // A result after lease expiry is still adopted while no newer attempt
    // has claimed the row (its attemptId is unchanged).
    const [job] = await tx
      .select({
        id: imageProcessingJob.id,
        runId: imageProcessingJob.runId,
        imageId: sql<ImageId>`${imageProcessingJob.imageId}`,
        derivativeId: imageProcessingJob.derivativeId,
        kind: imageProcessingJob.kind,
        state: imageProcessingJob.state,
        attemptId: imageProcessingJob.attemptId,
        leaseValid: sql<boolean>`${imageProcessingJob.leaseUntil} IS NOT NULL`,
        failures: imageProcessingJob.failures,
        lane: imageProcessingJob.lane,
        sourceContentHash: imageProcessingJob.sourceContentHash,
        processorRevision: imageProcessingJob.processorRevision,
        imageHash: image.sha256,
        imageStatus: image.status,
      })
      .from(imageProcessingJob)
      .innerJoin(
        image,
        and(eq(image.id, imageProcessingJob.imageId), notDeleted(image)),
      )
      .leftJoin(
        imageDerivative,
        and(eq(imageDerivative.id, imageProcessingJob.derivativeId)),
      )
      .where(eq(imageProcessingJob.id, input.result.jobId))
      .for("update", { of: [imageProcessingJob, image] });
    if (!canAdoptCompletion(job, input)) {
      await recordImageProcessingEvent(tx, {
        jobId: input.result.jobId,
        eventKey: `${input.result.attemptId}:rejected`,
        event: "completion.rejected",
        level: input.result.outcome.status === "failed" ? "error" : "debug",
        details: {
          result: input.result.outcome,
          reason: "Attempt, source, or lease no longer current",
        },
      });
      return { adopted: false, orphanKey: null };
    }
    const currentReceipt = latestImageExecutionReceipt(
      job.id,
      input.result.attemptId,
    );
    const [receipt] = await tx
      .select({ id: currentReceipt.id })
      .from(currentReceipt);
    if (!receipt)
      await appendInitialImageReceipt(tx, {
        jobId: job.id,
        attemptId: input.result.attemptId,
        state: "running",
      });
    const adopted =
      (await adoptFailedCompletion(tx, job, input)) ||
      (await adoptNegativeSubjectLiftCompletion(tx, job, input)) ||
      (await adoptSuccessfulCompletion(tx, job, input));
    if (!adopted) return { adopted: false, orphanKey: null };
    const outcome = input.result.outcome;
    await appendExecutionReceipt(tx, {
      id: input.result.attemptId,
      jobId: job.id,
      patch: {
        state: outcome.status === "completed" ? "ready" : outcome.status,
        completedAt: new Date().toISOString(),
        result: outcome,
        error: outcome.status === "completed" ? null : outcome.reason,
        diagnostics: {
          runtime: input.runtime ?? null,
          device: input.result.diagnostics ?? null,
          validation: input.verifiedDerivative
            ? {
                outcome: "validated transparent PNG",
                ...input.verifiedDerivative,
              }
            : (input.outputCheck ?? null),
        },
      },
    });
    await recordImageProcessingEvent(tx, {
      jobId: job.id,
      eventKey: `${input.result.attemptId}:completed`,
      event: `execution.${outcome.status}`,
      level: outcome.status === "failed" ? "error" : "info",
      details: outcome,
    });
    const pictureChanged =
      outcome.kind === "subject_lift" && outcome.status === "completed";
    if (pictureChanged) await queueGarmentPhotoFields(tx, job.imageId);
    const completionChange = await imageProcessingRecordChanges(tx, {
      jobIds: [job.id],
      statusImageIds: [job.imageId],
      pictureImageIds: pictureChanged ? [job.imageId] : [],
    });
    await recordChange(tx, {
      kind: "projection",
      ...completionChange,
      ringFromBackground: true,
    });
    if (
      job.kind === "describe_image" &&
      (job.processorRevision !== IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION ||
        outcome.status === "completed")
    )
      settledImageId = job.imageId;
    return { adopted: true, orphanKey: null };
  });
  if (settledImageId) {
    let committedDb = db;
    for (
      let parent = repositoryParentDatabase(committedDb);
      parent;
      parent = repositoryParentDatabase(committedDb)
    )
      committedDb = parent;
    const imageId: ImageId = settledImageId;
    await repositoryAfterCommit(db, async () => {
      await advancePhotoRunsForImageWithRepair(
        committedDb,
        imageId,
        schedulePhotoRunDescriptionsForAdvance,
      );
    });
  }
  return completion;
}

async function schedulePhotoRunDescriptionsForAdvance(
  db: Database,
  runId: RunId,
  imageCodes: readonly string[],
) {
  const submission = await createImageProcessingSubmission(db);
  const jobIds: ImageJobId[] = [];
  for (const shortcode of imageCodes) {
    const scheduled = await withTransactionDatabase(db, async (tx) => {
      const targetImageId = await resolveOrThrow(tx, "image", shortcode);
      const source = await getUploadedImageProcessingSource(
        tx,
        targetImageId,
        true,
      );
      if (!source) throw imageNotProcessable(shortcode);
      const existingIds = await readImageSubmissionJobIds(tx, targetImageId);
      const ids: ImageJobId[] = [];
      for (const [kind, processorRevision] of [
        ["describe_image", IMAGE_DESCRIPTION_PROCESSOR_REVISION],
        ["subject_lift", IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION],
        ["identify_image", IMAGE_IDENTIFICATION_PROCESSOR_REVISION],
      ] as const) {
        const id = await createImageProcessingJob(tx, {
          imageId: source.id,
          kind,
          sourceContentHash: source.sha256,
          processorRevision,
          runId,
        });
        if (id) ids.push(id);
      }
      await attachSubmissionJobs(tx, submission.id, ids, existingIds);
      return ids;
    });
    jobIds.push(...scheduled);
  }
  if (await hasDueCloudImageJobs(db, jobIds))
    await wakeCloudImageJobsAfterCommit(db);
  return submission;
}

/** Claim orphan keys in a transaction before best-effort post-commit deletion. */
export async function claimImageProcessingOrphans(
  db: Database,
  limit: number,
): Promise<string[]> {
  return await withTransaction(db, async (tx) => {
    // Signed companion PUT URLs last five minutes. Retaining keys longer than
    // that prevents a suspended client from recreating an object after the
    // cleanup worker saw a temporary 404.
    const expiredBefore = sql`now() - ${PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS + 60} * interval '1 second'`;
    const rows = await tx
      .select({ id: imageProcessingOrphan.id, key: imageProcessingOrphan.key })
      .from(imageProcessingOrphan)
      .where(
        and(
          lte(imageProcessingOrphan.createdAt, expiredBefore),
          notInArray(imageProcessingOrphan.reason, [...MAIL_UPLOAD_REASONS]),
        ),
      )
      .orderBy(asc(imageProcessingOrphan.createdAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    return rows.map((row) => row.key);
  });
}

export async function finalizeImageProcessingOrphans(
  db: Database,
  keys: readonly string[],
): Promise<void> {
  if (!keys.length) return;
  await getDb(db)
    .delete(imageProcessingOrphan)
    .where(inArray(imageProcessingOrphan.key, [...new Set(keys)]));
}

type DescriptionAnalysis = {
  imageId: ImageId;
  provider: string;
  model: string;
  promptRevision: number;
  resultSchemaRevision: number;
  inputFingerprint: string;
  result: ImageDescriptionResult;
  runtime?: AiAnalysisRuntime | null;
};

async function insertDescriptionAnalysis(
  db: Database | DrizzleTransaction,
  input: DescriptionAnalysis,
) {
  const [created] = await unwrapDb(db)
    .insert(aiAnalysis)
    .values({
      entityKind: "image",
      entityId: input.imageId,
      feature: "image-description",
      provider: input.provider,
      model: input.model,
      promptVersion: String(input.promptRevision),
      resultSchemaRevision: input.resultSchemaRevision,
      inputFingerprint: input.inputFingerprint,
      result: input.result,
      runtime: input.runtime ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: aiAnalysis.id });
  if (created) {
    await refreshImageEvidence(db, input.imageId, "analysis");
    if (input.result.garment) await queueGarmentPhotoFields(db, input.imageId);
  }
}

export async function queueGarmentPhotoFields(
  db: Database | DrizzleTransaction,
  imageId: ImageId,
  productId?: string,
) {
  const { rows } = await unwrapDb(db).execute<{ id: string }>(sql`
    SELECT DISTINCT p.id FROM "EntityAttachment" attachment
    JOIN "Product" p ON p.id = attachment."entityId" AND ${notDeleted("p")}
    WHERE attachment."imageId" = ${imageId}::uuid AND ${notDeleted("attachment")}
      AND attachment."entityKind" = ${entitySchema.enum.product}
      AND attachment.purpose = ${productImagePurpose.enum.item}
      AND ${categoryFeatureSql(sql`p."categoryId"`, "apparel")}
      ${productId ? sql`AND p.id = ${productId}::uuid` : sql``}
  `);
  await Promise.all(
    rows.map(({ id }) =>
      enqueueFieldFillAfterCommit(db, "product", id, garmentDecisionFields),
    ),
  );
}

export async function saveImageDescriptionAnalysis(
  db: Database,
  input: DescriptionAnalysis,
): Promise<void> {
  await insertDescriptionAnalysis(db, input);
  // The analysis identity retains the first response, including on provider retries.
  const result = await findCachedImageDescriptionAnalysis(db, {
    ...input,
    promptVersion: String(input.promptRevision),
  });
  if (!result)
    throw new Error("Persisted image description analysis is unavailable");
  const analysisChange = await imageProcessingRecordChanges(db, {
    statusImageIds: [input.imageId],
  });
  await recordChange(db, {
    kind: "projection",
    ...analysisChange,
    ringFromBackground: true,
  });
}

/**
 * One resolver for image renderers. It never fetches, queues, or charges: a
 * transparent URL is usable only after the child row reached ready status for
 * the original's current content hash.
 */
export async function loadImageRepresentations(
  db: Database | DrizzleTransaction,
  shortcodes: ImageReadScope,
): Promise<Map<string, ImageRepresentations>> {
  if (imageScopeEmpty(shortcodes)) return new Map();
  const result = await unwrapDb(db).execute(
    imageRepresentationRowsSql(shortcodes, compatibleSubjectLiftOutputs),
    "objects",
  );
  return imageRepresentationsFromRows(
    z.array(imageRepresentationRow).parse(result),
  );
}

type DescriptionHistory = Pick<
  typeof aiAnalysis.$inferSelect,
  | "provider"
  | "model"
  | "promptVersion"
  | "resultSchemaRevision"
  | "inputFingerprint"
  | "result"
  | "runtime"
  | "createdAt"
>;

function descriptionAnalyses(
  history: readonly DescriptionHistory[],
  sourceHash: string | null,
) {
  const toAnalysis = (entry: DescriptionHistory) => {
    const result = imageDescriptionResult.safeParse(entry.result);
    const promptRevision = Number(entry.promptVersion);
    if (
      !result.success ||
      !Number.isInteger(promptRevision) ||
      !entry.resultSchemaRevision
    )
      return null;
    return {
      provider: entry.provider ?? "legacy",
      model: entry.model,
      promptRevision,
      resultSchemaRevision: entry.resultSchemaRevision,
      inputFingerprint: entry.inputFingerprint,
      result: result.data,
      runtime: imageDescriptionAnalysis.shape.runtime.parse(entry.runtime),
      createdAt: entry.createdAt.toISOString(),
      preferred: false,
    };
  };
  const candidates = history.flatMap((entry, rawIndex) => {
    const analysis = toAnalysis(entry);
    return analysis ? [{ rawIndex, analysis }] : [];
  });
  const analyses = candidates
    .filter((entry) => entry.rawIndex < 20)
    .map((entry) => entry.analysis);
  const isPreferred = (entry: (typeof analyses)[number]) => {
    const fingerprint = parseImageDescriptionInputFingerprint(
      entry.inputFingerprint,
    );
    return (
      fingerprint !== null &&
      isCurrentPreferredImageDescription(fingerprint, {
        sourceContentHash: sourceHash,
        provider: entry.provider,
        model: entry.model,
        promptRevision: entry.promptRevision,
        resultSchemaRevision: entry.resultSchemaRevision,
      })
    );
  };
  // Bounded history must not hide the preferred or available current-source result.
  const available = candidates.map((entry) => entry.analysis);
  const currentPreferred =
    available.find(isPreferred) ??
    available.find(
      (entry) => selectImageDescription([entry], null, sourceHash) !== null,
    );
  if (
    currentPreferred &&
    !analyses.some(
      (entry) =>
        entry.createdAt === currentPreferred.createdAt &&
        entry.inputFingerprint === currentPreferred.inputFingerprint,
    )
  ) {
    if (analyses.length >= 20) analyses.pop();
    analyses.push(currentPreferred);
  }
  const preferred = analyses.findIndex(isPreferred);
  if (preferred >= 0) analyses[preferred]!.preferred = true;
  return analyses;
}

/** Preferred descriptions for a set of live images, using the same history policy as the image read. */
export async function getPreferredImageDescriptions(
  db: Database,
  ids: readonly ImageId[],
) {
  if (!ids.length)
    return new Map<ImageId, ReturnType<typeof descriptionAnalyses>[number]>();
  const sources = await getDb(db)
    .select({ id: image.id, sha256: image.sha256 })
    .from(image)
    .where(
      and(sql`${image.id} = ANY(${uuidArrayParam(ids)})`, notDeleted(image)),
    );
  if (sources.length !== new Set(ids).size) throw new Error("Image not found");
  const history = await getDb(db)
    .select({
      entityId: aiAnalysis.entityId,
      provider: aiAnalysis.provider,
      model: aiAnalysis.model,
      promptVersion: aiAnalysis.promptVersion,
      resultSchemaRevision: aiAnalysis.resultSchemaRevision,
      inputFingerprint: aiAnalysis.inputFingerprint,
      result: aiAnalysis.result,
      runtime: aiAnalysis.runtime,
      createdAt: aiAnalysis.createdAt,
    })
    .from(aiAnalysis)
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        sql`${aiAnalysis.entityId} = ANY(${uuidArrayParam(ids)})`,
        eq(aiAnalysis.feature, "image-description"),
        notDeleted(aiAnalysis),
      ),
    )
    .orderBy(desc(aiAnalysis.createdAt));
  const grouped = new Map<string, DescriptionHistory[]>();
  for (const row of history) {
    if (row.entityId === null) continue;
    const entries = grouped.get(row.entityId) ?? [];
    entries.push(row);
    grouped.set(row.entityId, entries);
  }
  const preferred = new Map<
    ImageId,
    ReturnType<typeof descriptionAnalyses>[number]
  >();
  for (const source of sources) {
    const found = descriptionAnalyses(
      grouped.get(source.id) ?? [],
      source.sha256,
    ).find((entry) => entry.preferred);
    if (found) preferred.set(source.id, found);
  }
  return preferred;
}

export async function getImageProcessingReadProjection(
  db: Database,
  imageId: ImageId,
) {
  const [source] = await getDb(db)
    .select({ shortcode: image.shortcode, sha256: image.sha256 })
    .from(image)
    .where(and(eq(image.id, imageId), notDeleted(image)))
    .limit(1);
  if (!source) throw new Error("Image not found");
  const representations = (
    await loadImageRepresentations(db, [source.shortcode])
  ).get(source.shortcode);
  if (!representations) throw new Error("Image not found");
  const jobs = await getDb(db)
    .select({
      kind: imageProcessingJob.kind,
      state: imageJobDisplayStateSql(),
      processorRevision: imageProcessingJob.processorRevision,
    })
    .from(imageProcessingJob)
    .where(
      and(
        eq(imageProcessingJob.imageId, imageId),
        eq(imageProcessingJob.sourceContentHash, source.sha256 ?? ""),
        currentImageProcessingProcessor(),
      ),
    )
    .orderBy(desc(imageProcessingJob.processorRevision));
  const cutout = await getDb(db)
    .select({ status: imageDerivative.status })
    .from(imageDerivative)
    .where(
      and(
        eq(imageDerivative.imageId, imageId),
        eq(imageDerivative.sourceContentHash, source.sha256 ?? ""),
        inArray(
          imageDerivative.processorRevision,
          compatibleSubjectLiftOutputs,
        ),
      ),
    )
    .orderBy(
      desc(eq(imageDerivative.status, "ready")),
      desc(imageDerivative.processorRevision),
    )
    .limit(1);
  const history = await getDb(db)
    .select({
      provider: aiAnalysis.provider,
      model: aiAnalysis.model,
      promptVersion: aiAnalysis.promptVersion,
      resultSchemaRevision: aiAnalysis.resultSchemaRevision,
      inputFingerprint: aiAnalysis.inputFingerprint,
      result: aiAnalysis.result,
      runtime: aiAnalysis.runtime,
      createdAt: aiAnalysis.createdAt,
    })
    .from(aiAnalysis)
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        eq(aiAnalysis.entityId, imageId),
        eq(aiAnalysis.feature, "image-description"),
        notDeleted(aiAnalysis),
      ),
    )
    .orderBy(desc(aiAnalysis.createdAt));
  const analyses = descriptionAnalyses(history, source.sha256);
  const correction = await readConfirmedDescription(db, imageId);
  return {
    representations,
    status: {
      cutout: cutout[0]?.status ?? null,
      description:
        jobs.find(
          (job) =>
            job.kind === "describe_image" &&
            job.processorRevision !==
              IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
        )?.state ?? null,
      identification:
        jobs.find((job) => job.kind === "identify_image")?.state ?? null,
    },
    analyses,
    correction: correction
      ? {
          description: correction.description,
          confirmedAt: correction.confirmedAt.toISOString(),
          owner: correction.owner,
        }
      : null,
  };
}

/** The device-assigned attempt that still owns the job, for release and renewal. */
async function deviceAssignment(
  tx: DrizzleTransaction,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    deviceId: DeviceId;
    userId: string;
  },
) {
  const assignmentReceipt = latestImageExecutionReceipt(
    imageProcessingJob.id,
    input.attemptId,
  );
  const [assignment] = await tx
    .select({
      state: imageProcessingJob.state,
      attemptId: imageProcessingJob.attemptId,
      leaseUntil: imageProcessingJob.leaseUntil,
      executor: assignmentReceipt.executor,
      assignedUserId: assignmentReceipt.assignedUserId,
    })
    .from(imageProcessingJob)
    .leftJoinLateral(assignmentReceipt, sql`true`)
    .where(imageJobReference(input.jobId))
    .limit(1)
    .for("update", { of: [imageProcessingJob] });
  if (!assignment) return { status: "obsolete" as const };
  if (assignment.state !== "pending") return { status: "obsolete" as const };
  return assignment.attemptId === input.attemptId &&
    assignment.assignedUserId === input.userId &&
    assignment.executor?.kind === "device" &&
    assignment.executor.deviceId === input.deviceId
    ? { status: "assigned" as const, leased: assignment.leaseUntil !== null }
    : { status: "lost" as const };
}

/**
 * A device stopped before finishing. Release is never an attempt: the job is
 * due again at once, and its next claim prefers another device. A release
 * after lease expiry still counts while no newer attempt replaced it.
 */
export async function releaseAssignedImageProcessingJob(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    deviceId: DeviceId;
    userId: string;
  },
): Promise<boolean> {
  const assigned = await withTransaction(db, async (tx) =>
    deviceAssignment(tx, input),
  );
  if (assigned.status !== "assigned") return false;
  return releaseImageProcessingLease(db, {
    jobId: input.jobId,
    attemptId: input.attemptId,
    reason: "Background execution released",
    event: "execution.released",
    source: "device",
  });
}

/** The device lease each renewal extends to. */
const DEVICE_LEASE_RENEWAL_MS = 60_000;

/**
 * A device heartbeat: extend the attempt's lease by 60 s while it still
 * owns the job. An expired lease no newer attempt replaced is renewed too,
 * matching late completion adoption. The command deadline is this lease.
 */
export async function renewAssignedImageProcessingLease(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    deviceId: DeviceId;
    userId: string;
  },
): Promise<
  | { ok: true; leaseExpiresAt: string }
  | { ok: false; reason: "lease_lost" | "job_obsolete" }
> {
  return withTransaction(db, async (tx) => {
    const assigned = await deviceAssignment(tx, input);
    if (assigned.status === "obsolete")
      return { ok: false as const, reason: "job_obsolete" as const };
    if (assigned.status !== "assigned" || !assigned.leased)
      return { ok: false as const, reason: "lease_lost" as const };
    const [source] = await tx
      .select({ id: image.id })
      .from(image)
      .innerJoin(imageProcessingJob, eq(imageProcessingJob.imageId, image.id))
      .where(
        and(
          imageJobReference(input.jobId),
          notDeleted(image),
          eq(image.status, ImageStatus.enum.UPLOADED),
          eq(image.sha256, imageProcessingJob.sourceContentHash),
          currentImageProcessingProcessor(),
        ),
      );
    if (!source) return { ok: false as const, reason: "job_obsolete" as const };
    const leaseUntil = new Date(Date.now() + DEVICE_LEASE_RENEWAL_MS);
    await tx
      .update(imageProcessingJob)
      .set({ leaseUntil })
      .where(imageJobReference(input.jobId));
    return { ok: true as const, leaseExpiresAt: leaseUntil.toISOString() };
  });
}

/**
 * Settle a device or cloud result on its job. Commands carry the job id (or,
 * for a command issued before ADR 0036, its retired Ask id).
 */
export async function completeImageProcessingJob(
  db: Database,
  reported: CompletionInput,
): Promise<{ adopted: boolean; orphanKey: string | null }> {
  const attempt = () =>
    withTransactionDatabase(db, async (tx) => {
      const [job] = await getDb(tx)
        .select({ id: imageProcessingJob.id })
        .from(imageProcessingJob)
        .where(imageJobReference(reported.result.jobId))
        .limit(1);
      if (!job) return { adopted: false, orphanKey: null };
      const result = { ...reported.result, jobId: job.id };
      const applied = await applyImageCompletion(tx, { ...reported, result });
      if (applied.adopted)
        await recordImageProcessingEvent(tx, {
          jobId: job.id,
          eventKey: `${result.attemptId}:answer`,
          event: "image.answer",
          details: result,
        });
      return applied;
    });
  return retryImageGate(db, attempt);
}
