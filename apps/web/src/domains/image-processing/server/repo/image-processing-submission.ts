import type { RunId, ImageJobId, ImageId } from "@cubby/schemas/identifiers";
import type { ImageProcessingJobKind } from "@cubby/schemas/image-processing";
import { and, eq, inArray } from "drizzle-orm";

import {
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
  isAttachmentEligibleForAutomaticSubjectLift,
  isImageSourceEligibleForAutomaticSubjectLift,
} from "~/domains/image-processing/server/repo/processor-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  unwrapDb,
  withTransactionDatabase,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, image } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  getUploadedImageProcessingSource,
  createImageProcessingJob,
  createImageProcessingJobs,
  imageNotProcessable,
} from "./image-processing";
import {
  createImageProcessingSubmission,
  attachSubmissionJobs,
  readImageSubmissionJobIds,
} from "./image-processing-history";

type ScheduledImageProcessing = { jobIds: ImageJobId[]; submissionId?: string };

const PROCESSORS = {
  identify_image: IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
  describe_image: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  subject_lift: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
};

/**
 * Automatic subject lift runs only for raster, non-screenshot, non-original-pinned
 * images attached to a catalog item entity (Product item, Ingredient, Device, Cookbook).
 * Unattached images, product labels, documents, and outdoor/scene entities skip auto-lift.
 */
async function isImageEligibleForAutomaticSubjectLift(
  db: Database | DrizzleTransaction,
  imageId: ImageId,
): Promise<boolean> {
  const q = unwrapDb(db);
  const [row] = await q
    .select({
      source: image.source,
      useOriginal: image.useOriginal,
      contentType: image.contentType,
    })
    .from(image)
    .where(and(eq(image.id, imageId), notDeleted(image)))
    .limit(1);
  if (!row || !isImageSourceEligibleForAutomaticSubjectLift(row)) {
    return false;
  }
  const attachments = await q
    .select({
      entityKind: entityAttachment.entityKind,
      purpose: entityAttachment.purpose,
    })
    .from(entityAttachment)
    .where(
      and(eq(entityAttachment.imageId, imageId), notDeleted(entityAttachment)),
    );
  return attachments.some((attachment) =>
    isAttachmentEligibleForAutomaticSubjectLift(attachment),
  );
}

export async function ensureCurrentImageWork(
  db: Database,
  imageId: ImageId,
  sourceContentHash: string,
  runId?: RunId | null,
  kinds: readonly ImageProcessingJobKind[] = [
    "identify_image",
    "describe_image",
    "subject_lift",
  ],
  options: { automatic?: boolean; reidentify?: boolean } = {},
): Promise<ImageJobId[]> {
  const automatic = options.automatic !== false;
  let effectiveKinds = [...new Set(kinds)];
  if (automatic && effectiveKinds.includes("subject_lift")) {
    const eligible = await isImageEligibleForAutomaticSubjectLift(db, imageId);
    if (!eligible) {
      effectiveKinds = effectiveKinds.filter((kind) => kind !== "subject_lift");
    }
  }
  const jobIds: ImageJobId[] = [];
  for (const kind of effectiveKinds) {
    const id = await createImageProcessingJob(
      db,
      {
        imageId,
        kind,
        sourceContentHash,
        processorRevision: PROCESSORS[kind],
        runId,
      },
      {
        replaceOutdated:
          options.reidentify === true &&
          (kind === "identify_image" || kind === "subject_lift"),
      },
    );
    if (id) jobIds.push(id);
  }
  return jobIds;
}

/**
 * {@link ensureCurrentImageWork}'s default kinds for many verified images in
 * a fixed number of statements: subject-lift eligibility is read for the whole
 * set, then every job is found or created together.
 */
export async function ensureCurrentImageWorkForImages(
  db: Database,
  images: readonly { id: ImageId; sha256: string }[],
  runId?: RunId | null,
): Promise<ImageJobId[]> {
  if (images.length === 0) return [];
  const ids = [...new Set(images.map((row) => row.id))];
  const q = unwrapDb(db);
  const sources = await q
    .select({
      id: image.id,
      source: image.source,
      useOriginal: image.useOriginal,
      contentType: image.contentType,
    })
    .from(image)
    .where(and(inArray(image.id, ids), notDeleted(image)));
  const sourceEligible = new Set(
    sources
      .filter((row) => isImageSourceEligibleForAutomaticSubjectLift(row))
      .map((row) => row.id),
  );
  const liftable = new Set<string>();
  if (sourceEligible.size > 0) {
    const attachments = await q
      .select({
        imageId: entityAttachment.imageId,
        entityKind: entityAttachment.entityKind,
        purpose: entityAttachment.purpose,
      })
      .from(entityAttachment)
      .where(
        and(
          inArray(entityAttachment.imageId, [...sourceEligible]),
          notDeleted(entityAttachment),
        ),
      );
    for (const attachment of attachments)
      if (isAttachmentEligibleForAutomaticSubjectLift(attachment))
        liftable.add(attachment.imageId);
  }
  return createImageProcessingJobs(
    db,
    images.flatMap((row) =>
      (["identify_image", "describe_image", "subject_lift"] as const)
        .filter((kind) => kind !== "subject_lift" || liftable.has(row.id))
        .map((kind) => ({
          imageId: row.id,
          kind,
          sourceContentHash: row.sha256,
          processorRevision: PROCESSORS[kind],
          runId,
        })),
    ),
  );
}

/** Schedule automatic subject lift when existing uploaded images gain a catalog attachment. */
export async function scheduleAutomaticSubjectLiftIfEligible(
  db: Database | DrizzleTransaction,
  imageIds: readonly ImageId[],
  runId?: RunId | null,
): Promise<ImageJobId[]> {
  if (imageIds.length === 0) return [];
  return withTransactionOn(db, async (tx) => {
    const rows = await unwrapDb(tx)
      .select({
        id: image.id,
        status: image.status,
        contentType: image.contentType,
        sha256: image.sha256,
      })
      .from(image)
      .where(and(inArray(image.id, [...imageIds]), notDeleted(image)));
    const txDb = databaseForTransaction(tx);
    const jobIds: ImageJobId[] = [];
    for (const row of rows) {
      if (
        row.status === "UPLOADED" &&
        row.contentType.startsWith("image/") &&
        row.sha256
      ) {
        const created = await ensureCurrentImageWork(
          txDb,
          row.id,
          row.sha256,
          runId,
          ["subject_lift"],
          { automatic: true },
        );
        jobIds.push(...created);
      }
    }
    return jobIds;
  });
}

/** Resolve the immutable source and append the submission's membership under its image lock. */
async function withSubmissionSource<T>(
  db: Database,
  shortcode: string,
  schedule: (
    tx: Database,
    source: NonNullable<
      Awaited<ReturnType<typeof getUploadedImageProcessingSource>>
    >,
    existingIds: ImageJobId[],
  ) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, async (tx) => {
    const imageId = await resolveOrThrow(tx, "image", shortcode);
    const source = await getUploadedImageProcessingSource(tx, imageId, true);
    if (!source) throw imageNotProcessable(shortcode);
    return schedule(tx, source, await readImageSubmissionJobIds(tx, imageId));
  });
}

export async function persistImageProcessingSubmission(
  db: Database,
  input: {
    id: string;
    kinds: readonly ImageProcessingJobKind[];
    automatic?: boolean;
    /**
     * Someone asked for this image: a finished identification or subject lift
     * from an earlier processor runs again. Cubby's own scheduling leaves it
     * unset and reuses it.
     */
    reidentify?: boolean;
    submission?: { id: string; publicId: string };
    /** The Run that requested this submission, when the caller has one. */
    runId?: RunId | null;
  },
): Promise<ScheduledImageProcessing> {
  return withSubmissionSource(db, input.id, async (tx, source, existingIds) => {
    const submission = input.automatic
      ? null
      : (input.submission ?? (await createImageProcessingSubmission(tx)));
    const unique = await ensureCurrentImageWork(
      tx,
      source.id,
      source.sha256,
      input.runId,
      input.kinds,
      {
        automatic: input.automatic === true,
        reidentify: input.reidentify,
      },
    );
    if (submission)
      await attachSubmissionJobs(tx, submission.id, unique, existingIds);
    const result: ScheduledImageProcessing = { jobIds: unique };
    if (submission) result.submissionId = submission.publicId;
    return result;
  });
}

export async function persistAppleImageDescriptionSubmission(
  db: Database,
  input: { id: string; runId?: RunId | null },
): Promise<{ jobId: ImageJobId | null }> {
  return withSubmissionSource(db, input.id, async (tx, source, existingIds) => {
    const submission = await createImageProcessingSubmission(tx);
    const jobId = await createImageProcessingJob(tx, {
      imageId: source.id,
      kind: "describe_image",
      sourceContentHash: source.sha256,
      processorRevision: IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
      runId: input.runId,
    });
    if (jobId)
      await attachSubmissionJobs(tx, submission.id, [jobId], existingIds);
    return { jobId };
  });
}
