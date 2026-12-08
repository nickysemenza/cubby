import type { AiAnalysisRuntime } from "@cubby/schemas/ai";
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
import type { ImageRepresentations } from "@cubby/schemas/image-summary";
import { askState } from "@cubby/schemas/kernel/machinery";
import { runStatus, VISIBLE_RUN_PURPOSES } from "@cubby/schemas/run-fields";
import { retryWithBackoff } from "@cubby/shared/retry";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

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
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { requestedRows } from "~/server/db/helpers/requested";
import {
  imageDerivative,
  imageProcessingEvent,
  imageProcessingOrphan,
  imageProcessingJob,
  imageProcessingSubmissionJob,
} from "~/server/db/image-processing-schema";
import { ask } from "~/server/db/kernel-schema";
import { getRelationalDb } from "~/server/db/relational";
import {
  repositoryQueries,
  repositoryAfterCommit,
  repositoryParentDatabase,
} from "~/server/db/repository-access.boundary";
import { aiAnalysis, image } from "~/server/db/schema";
import {
  imageLiftAsk,
  imageProcessAsk,
  deviceImageAsk,
  cloudImageAsk,
  imageExecutionEvidence,
  imageObservationEvidence,
} from "~/server/domains/image-processing/module";
import { appendExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipt-write";
import { latestImageExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipts";
import {
  imageRepresentationRowsSql,
  imageRepresentationRow,
  imageRepresentationsFromRows,
} from "~/server/domains/image-processing/repo/image-representations";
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
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/server/domains/image-processing/repo/processor-policy";
import { readConfirmedDescription } from "~/server/domains/image/repo/image-description-read";
import { MAIL_UPLOAD_REASONS } from "~/server/domains/mail/repo/mail-attachment-uploads";
import { advancePhotoRunsForImageWithRepair } from "~/server/domains/photo-import/repo/run/photo-run-advance";
import { createAppError } from "~/server/errors/app-error";
import { findPgError, isHouseholdGateRefusal } from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { findOrCreateWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  cancelExternalAsk,
  markExternalAskSent,
  renewExternalAsk,
  releaseExternalAsk,
  settleExternalAsk,
} from "~/server/kernel/api";
import { claimExternalAsk, activateExternalAsk } from "~/server/kernel/ask";
import { withdrawUnknownAsks } from "~/server/kernel/ask-retry-publication";
import { fenceClaim, livePartitionClaims } from "~/server/kernel/claim";
import { evidenceRow } from "~/server/kernel/declare";
import { HouseholdWriteBusyError, isPgDeadlock } from "~/server/kernel/gate";
import { loadProductionKernel } from "~/server/kernel/production-loader";
import { UNREGISTERED_ASK_KIND } from "~/server/kernel/vocab";
import { WorkSupersededError } from "~/server/kernel/work-errors";

import { fileImageAsk, queueCloudImageAsk, queueImageAsk } from "./image-asks";
import {
  imageJobClaimable,
  imageJobDisplayStateSql,
  imageJobReference,
} from "./image-job-state";
import {
  appendInitialImageReceipt,
  attachSubmissionJobs,
  createImageProcessingSubmission,
  readImageSubmissionJobIds,
  recordImageProcessingEvent,
} from "./image-processing-history";
import {
  ringDeviceWorkAt,
  ringImageProcessingCompanionsAfterCommit,
} from "./image-processing-ring";

/** Doorbell readers address records by shortcode, while workers hold storage UUIDs. */
async function imageProcessingRecordChanges(
  db: Database | DrizzleTransaction,
  jobIds: readonly (typeof imageProcessingJob.$inferSelect.id)[],
  imageIds: readonly ImageId[] = [],
) {
  const dbc = unwrapDb(db);
  return {
    imageJob:
      jobIds.length > 200
        ? null
        : jobIds.length
          ? (
              await dbc
                .select({ shortcode: imageProcessingJob.shortcode })
                .from(imageProcessingJob)
                .where(inArray(imageProcessingJob.id, [...jobIds]))
            ).map((row) => row.shortcode)
          : [],
    image:
      imageIds.length > 200
        ? null
        : imageIds.length
          ? (
              await dbc
                .select({ shortcode: image.shortcode })
                .from(image)
                .where(inArray(image.id, [...imageIds]))
            ).map((row) => row.shortcode)
          : [],
  };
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

export type ClaimedImageProcessingJob = {
  id: ImageJobId;
  /** Immutable ImageProcessingJob.id (preserved even when a new Ask generation is filed). */
  receiptId: ImageJobId;
  imageId: ImageId;
  kind: ImageProcessingJobKind;
  sourceContentHash: string;
  processorRevision: number;
  attemptId: string;
  /** Ask.wakeVersion captured with the claim so a racing funding reset is observed on deferral. */
  askWakeVersion: number;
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
    askId: string;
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
      ${JSON.stringify({ attemptId: input.attemptId, askId: input.askId, kind: input.kind })}::jsonb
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
  const [source] = await (lock ? query.for("update") : query);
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
  const cached = await getRelationalDb(db).query.aiAnalysis.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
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
        ),
    },
    columns: { result: true },
  });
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

    const job = await ensureImageProcessingJob(tx, {
      ...input,
      derivativeId: input.derivativeId ?? null,
      runId: input.runId ?? null,
    });
    return job.id;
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
    const transactionDb = databaseForTransaction(tx);
    if (!comparison) {
      const { rows } = await tx.execute<{ id: string; state: string }>(sql`
        WITH obsolete AS (
          UPDATE "ImageProcessingJob" SET "supersededAt" = now(), "leaseUntil" = NULL,
            state = CASE WHEN state = ${imageProcessingJobState.enum.pending} THEN ${imageProcessingJobState.enum.skipped} ELSE state END,
            "completedAt" = CASE WHEN state = ${imageProcessingJobState.enum.pending} THEN coalesce("completedAt", now()) ELSE "completedAt" END,
            "lastError" = CASE WHEN state = ${imageProcessingJobState.enum.pending} THEN coalesce("lastError", 'Image source content changed before processing') ELSE "lastError" END
          WHERE "imageId" = ${values.imageId}::uuid AND kind = ${values.kind}
            AND "supersededAt" IS NULL AND "sourceContentHash" <> ${values.sourceContentHash}
          RETURNING "askId"
        )
        UPDATE "Ask" SET "cancelledAt" = coalesce("cancelledAt", now()),
          "claimToken" = NULL, "claimDeadline" = NULL
        WHERE id IN (SELECT "askId" FROM obsolete)
          AND state <> ${askState.enum.answered}
        RETURNING id, state`);
      await withdrawUnknownAsks(
        transactionDb,
        rows.filter((row) => row.state === "unknown").map(({ id }) => id),
        true,
      );
    }
    const id = parseEntityId("imageJob", crypto.randomUUID());
    const { row } = await findOrCreateWithShortcode(tx, "imageJob", {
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
    if (row.state === "pending") await queueCloudImageAsk(transactionDb, row);
    if (row.state === "pending" && row.lane === "device")
      await ringImageProcessingCompanionsAfterCommit(tx);
    return row;
  });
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
    const derivative = await getRelationalDb(
      tx,
    ).query.imageDerivative.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              eq(imageDerivative.imageId, input.imageId),
              eq(imageDerivative.purpose, "transparent"),
              eq(imageDerivative.sourceContentHash, input.sourceContentHash),
              eq(
                imageDerivative.processorRevision,
                IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
              ),
            ),
          ),
      },
      columns: { id: true, status: true, failureReason: true },
    });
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
 * Settle open work whose source image was removed or replaced, whose device
 * work has a type no device command carries, or whose processor revision was
 * superseded: the only moot endings image work has. `jobId` scopes it to one
 * row about to be claimed; otherwise it takes a bounded batch.
 */
export async function retireObsoleteImageProcessingJobs(
  db: Database,
  input: { jobId: ImageJobId; expectedAskId?: string } | { limit: number },
): Promise<number> {
  const dbc = getDb(db);
  const scoped = "jobId" in input;
  const obsolete = and(
    inArray(imageProcessingJob.state, ["pending", "failed"]),
    scoped ? imageJobReference(input.jobId) : undefined,
    scoped && input.expectedAskId
      ? eq(imageProcessingJob.askId, input.expectedAskId)
      : undefined,
    // includes-deleted: retire work whose source image was removed.
    sql`EXISTS (SELECT 1 FROM ${image} WHERE ${image.id}=${imageProcessingJob.imageId} AND (${obsoleteImageProcessingSource()} OR NOT ${currentImageProcessingProcessor()}))`,
  );
  // Ask first, then request receipt: settlement takes the same lock order.
  const candidates = await dbc
    .select({ id: imageProcessingJob.id, askId: imageProcessingJob.askId })
    .from(imageProcessingJob)
    .where(obsolete)
    .orderBy(asc(imageProcessingJob.id))
    .limit(scoped ? 1 : input.limit);
  if (!candidates.length) return 0;
  for (const row of candidates)
    if (row.askId) await cancelExternalAsk(db, row.askId);
  const batch = candidates.map((row) => row.id);
  const result = {
    rows: await dbc
      .update(imageProcessingJob)
      .set({
        state: "skipped",
        completedAt: new Date(),
        leaseUntil: null,
        lastError: sql`coalesce(${imageProcessingJob.lastError}, 'Image source, type or processor is obsolete')`,
      })
      .where(and(obsolete, inArray(imageProcessingJob.id, batch)))
      .returning({ id: imageProcessingJob.id }),
  };
  const ids = result.rows.map((row) => row.id);
  if (!ids.length) return 0;
  await recordChange(db, {
    kind: "projection",
    categories: ["imageJob"],
    changes: await imageProcessingRecordChanges(db, ids),
  });
  return ids.length;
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
    .returning({ id: imageDerivative.id, key: imageDerivative.key });
  if (created) return created;
  const [live] = await tx
    .select({ id: imageDerivative.id, key: imageDerivative.key })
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
) {
  const [held] = await getDb(db)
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
  if (!held) throw new WorkSupersededError();
  await fenceClaim(
    repositoryQueries(db),
    { table: "Ask", id: claim.id },
    claim.attemptId,
  );
}

class DeviceImageAdmissionRefused extends Error {}

/**
 * Claim one job with a bounded lease. No HTTP path waits for device work.
 * Expired leases are safe to reclaim because every completion must echo
 * the row's attemptId; a reclaim counts as a failure, so a crash loop keeps
 * backing off and shows as needing attention.
 */
export async function claimImageProcessingJob(
  db: Database,
  input: {
    kinds: readonly ImageProcessingJobKind[];
    leaseMs: number;
    /** The cloud drain claims the one row it selected. */
    jobId?: ImageJobId;
    expectedAskId?: string;
    runnerClaim?: {
      id: string;
      token: string;
      deadline: Date;
      wakeVersion?: number;
    };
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
      if (input.jobId && !input.runnerClaim)
        await retireObsoleteImageProcessingJobs(databaseForTransaction(tx), {
          jobId: input.jobId,
          expectedAskId: input.expectedAskId,
        });
      // A retry prefers a different device than the one its last attempt ran
      // on. Within that preference, take the oldest eligible work first.
      const devicePull = input.processorRevisions !== undefined;
      const batch = input.deviceBatch;
      const liftLimit =
        batch && !batch.subjectLiftFull && input.kinds.includes("subject_lift")
          ? imageLiftAsk.claimLimit
          : undefined;
      const liftCapacity = liftLimit
        ? livePartitionClaims(sql`${liftLimit.partition}`, sql`now()`)
        : undefined;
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
            askId: imageProcessingJob.askId,
            leaseUntil: imageProcessingJob.leaseUntil,
            lane: imageProcessingJob.lane,
            derivativeId: imageProcessingJob.derivativeId,
            runAt: imageProcessingJob.runAt,
            runId: imageProcessingJob.runId,
            previousAsk: {
              state: ask.state,
              cancelledAt: ask.cancelledAt,
              generation: sql<
                number | null
              >`(${ask.input}->'input'->>'generation')::int`,
            },
            originalKey: image.key,
            originalContentType: image.contentType,
            imageShortcode: image.shortcode,
            derivativeKey: imageDerivative.key,
            liftAvailable:
              liftLimit && liftCapacity
                ? sql<boolean>`CASE WHEN ${imageProcessingJob.kind} = ${"subject_lift"}
                  THEN ${liftCapacity} < ${liftLimit.slots} ELSE true END`
                : sql<boolean>`true`,
          })
          .from(imageProcessingJob)
          .innerJoin(
            image,
            and(
              eq(image.id, imageProcessingJob.imageId),
              notDeleted(image),
              eq(image.status, "UPLOADED"),
              eq(image.sha256, imageProcessingJob.sourceContentHash),
            ),
          )
          .leftJoin(
            imageDerivative,
            and(eq(imageDerivative.id, imageProcessingJob.derivativeId)),
          )
          .leftJoin(
            ask,
            and(
              eq(imageProcessingJob.lane, "device"),
              eq(ask.id, imageProcessingJob.askId),
            ),
          )
          .where(
            and(
              input.expectedAskId
                ? eq(imageProcessingJob.askId, input.expectedAskId)
                : undefined,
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
              input.runnerClaim
                ? eq(imageProcessingJob.state, "pending")
                : imageJobClaimable(),
              currentImageProcessingProcessor(),
              devicePull ? eq(imageProcessingJob.lane, "device") : undefined,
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
            asc(
              devicePull
                ? imageProcessingJob.createdAt
                : imageProcessingJob.runAt,
            ),
            asc(imageProcessingJob.id),
          )
          .limit(limit)
          // An exact-attempt recovery waits for the row instead of skipping it:
          // a skipped lapsed attempt would otherwise wait for the hourly cron.
          .for(
            "update",
            input.runnerClaim
              ? { of: [imageProcessingJob] }
              : input.attemptId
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
        // Capacity is checked again by claimExternalAsk under its partition lock.
        // Avoid filing and rolling back a new Ask when the partition is already full.
        batch.subjectLiftFull = true;
        batch.refusedIds.push(candidate.id);
        batch.candidateIds = undefined;
        return null;
      }
      const {
        previousAsk,
        attemptId: previousAttemptId,
        leaseUntil: previousLease,
      } = candidate;
      const transactionDb = databaseForTransaction(tx);
      const previousAskId =
        candidate.lane === "device" &&
        (!previousAsk ||
          previousAsk.cancelledAt ||
          (previousAsk.state === askState.enum.answered && !previousLease))
          ? candidate.askId
          : null;
      const executor =
        input.deviceId ?? (input.runnerClaim ? "kernel" : "cloud");
      const receipt = candidate;
      const take = async (step: Database) => {
        const { id, kind } =
          receipt.lane === "device"
            ? await fileImageAsk(
                step,
                previousAskId ? { ...receipt, askId: null } : receipt,
                previousAskId,
                previousAsk?.generation ?? null,
              )
            : await queueImageAsk(step, receipt);
        if (input.runnerClaim)
          return input.runnerClaim.id === id &&
            (await activateExternalAsk(step, input.runnerClaim, executor))
            ? input.runnerClaim
            : null;
        return claimExternalAsk(step, kind, {
          id,
          executor,
          leaseMs: input.leaseMs,
        });
      };
      // A full claim partition must leave both the Ask and its job untouched.
      const claim =
        candidate.lane === "device" && (!candidate.askId || previousAskId)
          ? await withTransactionDatabase(transactionDb, async (step) => {
              const admitted = await take(step);
              if (!admitted) throw new DeviceImageAdmissionRefused();
              return admitted;
            }).catch((error: unknown) => {
              if (error instanceof DeviceImageAdmissionRefused) return null;
              throw error;
            })
          : await take(transactionDb);
      if (!claim) {
        if (batch) {
          batch.refusedIds.push(candidate.id);
          batch.refusedKind = candidate.kind;
          batch.candidateIds = undefined;
        }
        return null;
      }
      const attemptId = claim.token;
      const leaseExpiresAt = claim.deadline;
      let askWakeVersion =
        "wakeVersion" in claim && typeof claim.wakeVersion === "number"
          ? claim.wakeVersion
          : undefined;
      if (askWakeVersion === undefined) {
        const wakeRows = await tx.execute<{ wakeVersion: number }>(
          sql`SELECT "wakeVersion" FROM "Ask" WHERE id = ${claim.id}::uuid`,
        );
        askWakeVersion = wakeRows.rows[0]?.wakeVersion ?? 0;
      }
      if (devicePull && previousLease && previousAttemptId) {
        const previous = latestImageExecutionReceipt(
          candidate.id,
          previousAttemptId,
        );
        const [running] = await tx
          .select({ id: previous.id })
          .from(previous)
          .where(eq(previous.state, "running"));
        if (running)
          await appendExecutionReceipt(tx, {
            id: previousAttemptId,
            jobId: candidate.id,
            patch: {
              state: "released",
              completedAt: now.toISOString(),
              error: "Background execution lease expired",
            },
          });
      }
      // A cloud attempt that provably never left the provider does not spend a failure on reclaim.
      const previousCloudUnsent = await isPreviousCloudAttemptUnsent(
        tx,
        candidate,
        attemptId,
      );
      // A device lease can lapse while every device idles; the ring covers it.
      if (candidate.lane === "device" && !input.deviceBatch)
        await ringDeviceWorkAt(tx, leaseExpiresAt);
      let derivativeId = candidate.derivativeId;
      let derivativeKey = candidate.derivativeKey;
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
        if (derivativeId && needsNewKey)
          await tx
            .update(imageDerivative)
            .set({ key: derivativeKey, status: "pending", failureReason: null })
            .where(eq(imageDerivative.id, derivativeId));
      }
      await tx
        .update(imageProcessingJob)
        .set({
          attemptId,
          askId: claim.id,
          dispatchedAt: now,
          leaseUntil: leaseExpiresAt,
          waitReason: null,
          ...(derivativeId !== candidate.derivativeId ? { derivativeId } : {}),
          ...(previousLease && !previousCloudUnsent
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
          askId: claim.id,
          kind: candidate.kind,
        });
      }
      // Every claim changes the displayed job status (Pending → Leased), and
      // open image screens rely on this ring instead of polling.
      await recordChange(tx, {
        kind: "projection",
        categories: ["image", "imageJob"],
        ringFromBackground: true,
        changes: {
          imageJob: [candidate.shortcode],
          image: [candidate.imageShortcode],
        },
      });
      return {
        id: parseEntityId("imageJob", claim.id),
        receiptId: parseEntityId("imageJob", candidate.id),
        imageId: parseEntityId("image", candidate.imageId),
        kind: candidate.kind,
        sourceContentHash: candidate.sourceContentHash,
        processorRevision: candidate.processorRevision,
        originalKey: candidate.originalKey,
        originalContentType: candidate.originalContentType,
        runId: candidate.runId,
        derivativeId,
        derivativeKey,
        attemptId,
        askWakeVersion,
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
  for (const claim of input.claims) {
    if (
      !(await renewExternalAsk(
        db,
        { id: claim.jobId, token: claim.attemptId, executor: input.deviceId },
        input.leaseMs,
      ))
    )
      throw new WorkSupersededError();
    await markExternalAskSent(
      db,
      { id: claim.jobId, token: claim.attemptId },
      "apple_device",
    );
  }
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
        sql`${imageProcessingJob.askId} = ANY(${uuidArrayParam(input.claims.map((claim) => claim.jobId))})`,
        sql`EXISTS (SELECT 1 FROM ${claims.from} WHERE claims."jobId" = ${imageProcessingJob.askId} AND claims."attemptId" = ${imageProcessingJob.attemptId})`,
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
    // Canonical lock order: Ask first, then ImageProcessingJob (matches settlement and deferral).
    const claimRows = await tx.execute<{ id: string; executor: string }>(sql`
      SELECT a.id, a.executor FROM "Ask" a
      WHERE (a.id = ${input.jobId}::uuid
        OR a.id = (SELECT j."askId" FROM "ImageProcessingJob" j WHERE j.id = ${input.jobId}::uuid))
        AND a."claimToken" = ${input.attemptId}::uuid
        AND a."cancelledAt" IS NULL
      ORDER BY a.id
      FOR UPDATE OF a`);
    const current = claimRows.rows[0];
    const executor = current?.executor;
    if (!current || !executor) return false;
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
    if (
      !(await releaseExternalAsk(
        databaseForTransaction(tx),
        { id: current.id, token: input.attemptId, executor },
        {
          availableAt: input.delayMs
            ? new Date(Date.now() + input.delayMs)
            : undefined,
          runnerOwned: executor === "kernel",
        },
      ))
    )
      return false;
    if (job.lane === "device")
      await cancelExternalAsk(databaseForTransaction(tx), current.id);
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
        jobId: input.jobId,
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
    await recordChange(tx, {
      kind: "projection",
      categories: ["image", "imageJob"],
      ringFromBackground: true,
      changes: await imageProcessingRecordChanges(
        tx,
        [input.jobId],
        [parseEntityId("image", job.imageId)],
      ),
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

/** Refile current work quarantined before its processor was registered. */
export async function refileUnregisteredImageAsks(
  db: Database,
  limit: number,
): Promise<number> {
  return withTransaction(db, async (tx) => {
    const jobs = await tx
      .select({ job: imageProcessingJob, oldAskId: ask.id })
      .from(ask)
      .innerJoin(imageProcessingJob, eq(imageProcessingJob.askId, ask.id))
      .innerJoin(image, eq(image.id, imageProcessingJob.imageId))
      .where(
        and(
          eq(ask.feature, imageProcessAsk.feature),
          eq(ask.state, askState.enum.queued),
          eq(ask.lastError, sql`${UNREGISTERED_ASK_KIND} || ${ask.feature}`),
          sql`${ask.attempts} >= ${ask.maxAttempts}`,
          isNull(ask.cancelledAt),
          isNull(ask.sentAt),
          isNull(ask.claimToken),
          eq(imageProcessingJob.state, "pending"),
          isNull(imageProcessingJob.supersededAt),
          notDeleted(imageProcessingJob),
          eq(image.status, ImageStatus.enum.UPLOADED),
          eq(image.sha256, imageProcessingJob.sourceContentHash),
          notDeleted(image),
        ),
      )
      .orderBy(asc(ask.id))
      .limit(limit)
      .for("update", { of: [ask, imageProcessingJob], skipLocked: true });
    const txDb = databaseForTransaction(tx);
    for (const { job, oldAskId } of jobs) {
      await cancelExternalAsk(txDb, oldAskId);
      const [reset] = await tx
        .update(imageProcessingJob)
        .set({
          askId: null,
          attemptId: null,
          leaseUntil: null,
          runAt: sql`clock_timestamp()`,
          waitReason: null,
          lastError: null,
          failures: 0,
        })
        .where(eq(imageProcessingJob.id, job.id))
        .returning();
      await queueCloudImageAsk(txDb, reset!, oldAskId);
    }
    if (jobs.some(({ job }) => job.kind === "subject_lift"))
      await ringImageProcessingCompanionsAfterCommit(tx);
    return jobs.length;
  });
}

/** A terminal queue outcome stays on the current job and retires this Ask. */
export async function failCurrentImageAsk(
  db: Database,
  askId: string,
  reason:
    | "attempts_exhausted"
    | "provider_outcome_unknown"
    | "requester_cancelled"
    | "source_obsolete",
  token?: string,
): Promise<void> {
  const run = () =>
    withTransactionDatabase(db, async (tx) => {
      const q = getDb(tx);
      const { rows } = await q.execute<{ id: string }>(sql`
      UPDATE "Ask" SET "cancelledAt" = coalesce("cancelledAt", now()),
        "claimToken" = NULL, "claimDeadline" = NULL
      WHERE id = ${askId}::uuid
        AND state = ${askState.enum.queued}
        ${token ? sql`AND "claimToken" = ${token}::uuid` : sql``}
      RETURNING id`);
      if (!rows.length) return;
      const jobs = await q
        .update(imageProcessingJob)
        .set({
          state: "failed",
          completedAt: new Date(),
          leaseUntil: null,
          waitReason: null,
          lastError: reason,
          ...(reason === "provider_outcome_unknown" && {
            result: sql`jsonb_build_object('kind', ${imageProcessingJob.kind},
            'status', ${"failed"}::text, 'reason', ${reason}::text, 'retryable', false)`,
          }),
        })
        .where(
          and(
            eq(imageProcessingJob.askId, askId),
            eq(imageProcessingJob.state, "pending"),
          ),
        )
        .returning({
          id: imageProcessingJob.id,
          imageId: imageProcessingJob.imageId,
          derivativeId: imageProcessingJob.derivativeId,
          sourceContentHash: imageProcessingJob.sourceContentHash,
          processorRevision: imageProcessingJob.processorRevision,
        });
      for (const job of jobs) {
        await failPendingImageDerivative(q, job, reason);
        await recordChange(tx, {
          kind: "projection",
          categories: ["image", "imageJob"],
          ringFromBackground: true,
          changes: await imageProcessingRecordChanges(
            tx,
            [job.id],
            [job.imageId],
          ),
        });
      }
    });
  if (isTransaction(getDb(db))) return run();
  await retryWithBackoff(run, {
    delayFor: (result, retryIndex) => {
      if (result.ok || !isTransientImageGateError(result.error)) {
        return null;
      }
      const base = IMAGE_COMPLETION_GATE_RETRY_DELAYS_MS[retryIndex];
      return base === undefined
        ? null
        : Math.round(base * (0.8 + Math.random() * 0.4));
    },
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
        attempts: imageProcessingJob.attempts,
        askId: imageProcessingJob.askId,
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
          eq(imageProcessingJob.state, "failed"),
          isNull(imageProcessingJob.leaseUntil),
          options.imageIds
            ? inArray(imageProcessingJob.imageId, [...options.imageIds])
            : options.imageId
              ? eq(imageProcessingJob.imageId, options.imageId)
              : sql`false`,
          sql`NOT EXISTS (SELECT 1 FROM "Ask" a WHERE a.id = ${imageProcessingJob.askId} AND a.state = ${askState.enum.unknown} AND a."cancelledAt" IS NULL)`,
          options.kinds
            ? inArray(imageProcessingJob.kind, [...options.kinds])
            : undefined,
          currentImageProcessingProcessor(),
        ),
      )
      .orderBy(asc(imageProcessingJob.id))
      .for("update", { skipLocked: true });
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    await tx
      .update(imageProcessingJob)
      .set({
        state: "pending",
        completedAt: null,
        askId: null,
        attemptId: null,
        runAt: sql`clock_timestamp()`,
        waitReason: null,
        failures: 0,
        runId: sql`CASE WHEN ${imageProcessingJob.lastError} = ${"requester_cancelled"} THEN NULL ELSE ${imageProcessingJob.runId} END`,
        ...(options.submissionId ? { submissionId: options.submissionId } : {}),
      })
      .where(inArray(imageProcessingJob.id, ids));
    const pending = await tx
      .select()
      .from(imageProcessingJob)
      .where(inArray(imageProcessingJob.id, ids));
    const previous = new Map(rows.map(({ id, askId }) => [id, askId]));
    for (const receipt of pending)
      await queueCloudImageAsk(
        databaseForTransaction(tx),
        receipt,
        previous.get(receipt.id),
      );
    if (options.submissionId)
      await tx
        .insert(imageProcessingSubmissionJob)
        .values(
          rows.map((row) => ({
            submissionId: options.submissionId!,
            jobId: row.id,
            disposition: "retry",
            baselineAttempts: row.attempts,
          })),
        )
        .onConflictDoNothing();
    await ringImageProcessingCompanionsAfterCommit(tx);
    await recordChange(tx, {
      kind: "projection",
      categories: ["imageJob"],
      changes: await imageProcessingRecordChanges(tx, ids),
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
    await tx
      .insert(aiAnalysis)
      .values({
        entityKind: "image",
        entityId: job.imageId,
        feature: "image-description",
        provider: analysis.provider,
        model: analysis.model,
        promptVersion: String(analysis.promptRevision),
        resultSchemaRevision: analysis.resultSchemaRevision,
        inputFingerprint: analysis.inputFingerprint,
        result: outcome.description,
        runtime: input.runtime ?? null,
      })
      .onConflictDoNothing();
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
    await recordChange(tx, {
      kind: "projection",
      categories: ["image", "imageJob", "relatedData"],
      ringFromBackground: true,
      changes: await imageProcessingRecordChanges(tx, [job.id], [job.imageId]),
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
  for (const shortcode of imageCodes) {
    await withTransactionDatabase(db, async (tx) => {
      const targetImageId = await resolveOrThrow(tx, "image", shortcode);
      const source = await getUploadedImageProcessingSource(
        tx,
        targetImageId,
        true,
      );
      if (!source) throw imageNotProcessable(shortcode);
      const existingIds = await readImageSubmissionJobIds(tx, targetImageId);
      const jobIds: ImageJobId[] = [];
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
        if (id) jobIds.push(id);
      }
      await attachSubmissionJobs(tx, submission.id, jobIds, existingIds);
    });
  }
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

export async function saveImageDescriptionAnalysis(
  db: Database,
  input: {
    imageId: ImageId;
    provider: string;
    model: string;
    promptRevision: number;
    resultSchemaRevision: number;
    inputFingerprint: string;
    result: ImageDescriptionResult;
    runtime?: AiAnalysisRuntime;
  },
): Promise<void> {
  await getDb(db)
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
    .onConflictDoNothing();
  // The analysis identity retains the first response, including on provider retries.
  const result = await findCachedImageDescriptionAnalysis(db, {
    ...input,
    promptVersion: String(input.promptRevision),
  });
  if (!result)
    throw new Error("Persisted image description analysis is unavailable");
  await recordChange(db, {
    kind: "projection",
    categories: ["image"],
    ringFromBackground: true,
    changes: await imageProcessingRecordChanges(db, [], [input.imageId]),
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
  const source = await getRelationalDb(db).query.image.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(table, and(eq(image.id, imageId), notDeleted(image))),
    },
    columns: { shortcode: true, sha256: true },
  });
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
            job.processorRevision === IMAGE_DESCRIPTION_PROCESSOR_REVISION,
        )?.state ?? null,
      identification:
        jobs.find(
          (job) =>
            job.kind === "identify_image" &&
            job.processorRevision === IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
        )?.state ?? null,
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
    const leaseUntil = await renewExternalAsk(
      databaseForTransaction(tx),
      { id: input.jobId, token: input.attemptId, executor: input.deviceId },
      DEVICE_LEASE_RENEWAL_MS,
    );
    if (!leaseUntil)
      return { ok: false as const, reason: "lease_lost" as const };
    await tx
      .update(imageProcessingJob)
      .set({ leaseUntil })
      .where(imageJobReference(input.jobId));
    return { ok: true as const, leaseExpiresAt: leaseUntil.toISOString() };
  });
}

const IMAGE_COMPLETION_GATE_RETRY_DELAYS_MS = [100, 250, 500, 1_000] as const;

function isTransientImageGateError(error: unknown): boolean {
  return (
    error instanceof HouseholdWriteBusyError ||
    isHouseholdGateRefusal(error) ||
    findPgError(error)?.code === "55P03" ||
    isPgDeadlock(error)
  );
}

/** The device/cloud result crosses one kernel settlement boundary before becoming Image evidence. */
export async function completeImageProcessingJob(
  db: Database,
  reported: CompletionInput,
): Promise<{ adopted: boolean; orphanKey: string | null }> {
  const attempt = () =>
    withTransactionDatabase(db, async (tx) => {
      const q = getDb(tx);
      const rows = await q.execute<{
        executor: string;
        feature: string;
        receiptId: string;
        inputHash: string;
        sourceImageId: string;
      }>(
        sql`SELECT executor,feature,"inputHash",input->${"input"}->>${"imageId"} AS "sourceImageId",input->${"input"}->>${"receiptId"} AS "receiptId" FROM "Ask" WHERE id=${reported.result.jobId}::uuid`,
      );
      const row = rows.rows[0];
      if (!row?.executor) return { adopted: false, orphanKey: null };
      const usage = await q.execute<{
        cost: number | null;
        standard: number | null;
      }>(
        sql`SELECT round(coalesce(sum("chargedCost"),0)::numeric*1000000)::bigint AS cost,round(coalesce(sum("standardCost"),0)::numeric*1000000)::bigint AS standard FROM "AiUsage" WHERE "jobId"=${reported.result.attemptId} AND "jobKind"='image_processing_attempt'`,
      );
      const model = z.string().safeParse(reported.runtime?.model);
      const kind = [
        deviceImageAsk,
        cloudImageAsk,
        imageProcessAsk,
        imageLiftAsk,
      ].find((candidate) => candidate.feature === row.feature);
      if (!kind) return { adopted: false, orphanKey: null };
      const settled = await settleExternalAsk(
        tx,
        (await loadProductionKernel()).registry,
        kind,
        {
          id: reported.result.jobId,
          token: reported.result.attemptId,
          executor: row.executor,
        },
        {
          output: reported.result,
          costMicros: Number(usage.rows[0]?.cost ?? 0),
          raw: JSON.stringify({
            standardCostMicros: Number(usage.rows[0]?.standard ?? 0),
          }),
          model: model.success ? model.data : null,
        },
        {
          mode: "member",
          validate: async (tx, input) => {
            const current = await getDb(tx).execute<{ id: string }>(
              sql`SELECT j.id FROM "ImageProcessingJob" j JOIN "Image" i ON i.id=j."imageId" WHERE j.id=${row.receiptId}::uuid AND i.sha256=${input.sourceContentHash} AND j."sourceContentHash"=i.sha256 AND i.status=${ImageStatus.enum.UPLOADED} AND j."processorRevision"=${input.processorRevision} AND (j."supersededAt" IS NULL OR j."processorRevision"=${IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION}) AND j.state=${"pending"} AND j."attemptId"=${reported.result.attemptId}::uuid AND j."leaseUntil" IS NOT NULL AND ${notDeleted("i")} FOR UPDATE OF j,i`,
            );
            return current.rows.length > 0;
          },
          evidence: async (tx, output) => {
            const applied = await applyImageCompletion(tx, {
              ...reported,
              result: {
                ...reported.result,
                jobId: parseEntityId("imageJob", row.receiptId),
              },
            });
            if (!applied.adopted) throw new WorkSupersededError();
            return [
              evidenceRow(imageObservationEvidence, {
                entityKind: "image",
                entityId: row.sourceImageId,
                inputHash: row.inputHash,
                kind: "processed-image",
                value: output,
              }),
              evidenceRow(imageExecutionEvidence, {
                jobId: parseEntityId("imageJob", row.receiptId),
                eventKey: `${output.attemptId}:answer`,
                event: "image.answer",
                details: output,
              }),
            ];
          },
        },
      );
      if (settled.status === "refused")
        await recordImageProcessingEvent(tx, {
          jobId: parseEntityId("imageJob", row.receiptId),
          eventKey: `${reported.result.attemptId}:rejected`,
          event: "completion.rejected",
          level:
            reported.result.outcome.status === "failed" ? "error" : "debug",
          details: {
            reason: "Claim or source revision no longer current",
            result: reported.result.outcome,
          },
        });
      if (
        settled.status !== "refused" &&
        settled.output.outcome.status === "failed"
      ) {
        // A replay may be the first call to reach a retry left between settlement
        // and successor creation. Never clear the Ask of a newer attempt.
        const [job] = await q
          .select()
          .from(imageProcessingJob)
          .where(
            and(
              eq(
                imageProcessingJob.id,
                parseEntityId("imageJob", row.receiptId),
              ),
              eq(imageProcessingJob.state, "pending"),
              eq(imageProcessingJob.attemptId, settled.output.attemptId),
              or(
                eq(imageProcessingJob.askId, reported.result.jobId),
                isNull(imageProcessingJob.askId),
              ),
            ),
          )
          .for("update");
        if (job)
          await queueCloudImageAsk(
            tx,
            { ...job, askId: null },
            reported.result.jobId,
          );
      }
      return { adopted: settled.status === "settled", orphanKey: null };
    });
  if (isTransaction(getDb(db))) return attempt();
  return retryWithBackoff(attempt, {
    delayFor: (result, retryIndex) => {
      if (result.ok || !isTransientImageGateError(result.error)) {
        return null;
      }
      const base = IMAGE_COMPLETION_GATE_RETRY_DELAYS_MS[retryIndex];
      return base === undefined
        ? null
        : Math.round(base * (0.8 + Math.random() * 0.4));
    },
  });
}
