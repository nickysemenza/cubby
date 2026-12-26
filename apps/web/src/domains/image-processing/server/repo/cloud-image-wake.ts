import type { ImageJobId, RunId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { image, photoRunImage } from "~/server/db/schema";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { imageJobClaimable } from "./image-job-state";

const CLOUD_IMAGE_JOBS_WAKE_KEY = "cloud_image_jobs";

/**
 * Wake the cloud image job consumer once after commit. Keyed `runAfterCommit`
 * coalesces repeated calls in the same transaction or request scope into a
 * single queue message and drops the wake if the transaction rolls back.
 */
export async function wakeCloudImageJobsAfterCommit(
  db: Database | DrizzleTransaction,
): Promise<void> {
  await runAfterCommit(db, {
    key: CLOUD_IMAGE_JOBS_WAKE_KEY,
    items: [true],
    flush: async () => {
      await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "cloud_image_jobs",
      });
    },
  });
}

/** Whether any of `jobIds` is a current, claimable cloud job ready to run now. */
export async function hasDueCloudImageJobs(
  db: Database | DrizzleTransaction,
  jobIds: readonly ImageJobId[],
): Promise<boolean> {
  if (jobIds.length === 0) return false;
  const [row] = await unwrapDb(db)
    .select({ id: imageProcessingJob.id })
    .from(imageProcessingJob)
    .innerJoin(
      image,
      and(
        eq(image.id, imageProcessingJob.imageId),
        eq(image.status, "UPLOADED"),
        eq(image.sha256, imageProcessingJob.sourceContentHash),
        notDeleted(image),
      ),
    )
    .where(
      and(
        inArray(imageProcessingJob.id, [...jobIds]),
        eq(imageProcessingJob.lane, "cloud"),
        imageJobClaimable(),
        isNull(imageProcessingJob.supersededAt),
        notDeleted(imageProcessingJob),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Whether any pending photo in a photo Run has a current, claimable cloud job. */
export async function hasDueCloudImageJobsForPhotoRun(
  db: Database | DrizzleTransaction,
  runId: RunId,
): Promise<boolean> {
  const [row] = await unwrapDb(db)
    .select({ id: imageProcessingJob.id })
    .from(photoRunImage)
    .innerJoin(
      image,
      and(
        eq(image.id, photoRunImage.imageId),
        eq(image.status, "UPLOADED"),
        notDeleted(image),
      ),
    )
    .innerJoin(
      imageProcessingJob,
      and(
        eq(imageProcessingJob.imageId, image.id),
        eq(imageProcessingJob.sourceContentHash, image.sha256),
        eq(imageProcessingJob.lane, "cloud"),
        imageJobClaimable(),
        isNull(imageProcessingJob.supersededAt),
        notDeleted(imageProcessingJob),
      ),
    )
    .where(
      and(eq(photoRunImage.runId, runId), eq(photoRunImage.state, "pending")),
    )
    .limit(1);
  return row !== undefined;
}
