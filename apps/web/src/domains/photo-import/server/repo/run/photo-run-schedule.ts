import type { ImageJobId, RunId } from "@cubby/schemas/identifiers";

import {
  hasDueCloudImageJobs,
  wakeCloudImageJobsAfterCommit,
} from "~/domains/image-processing/server/repo/cloud-image-wake";
import { createImageProcessingSubmission } from "~/domains/image-processing/server/repo/image-processing-history";
import { persistImageProcessingSubmission } from "~/domains/image-processing/server/repo/image-processing-submission";
import type { Database } from "~/server/db";

/**
 * Schedule a photo Run's per-image work (description, subject lift,
 * identification). Idempotent per job identity; the lifecycle's repair and
 * finalize share it.
 */
export async function schedulePhotoRunImageProcessing(
  db: Database,
  runId: RunId,
  imageCodes: readonly string[],
) {
  const submission = await createImageProcessingSubmission(db);
  const jobIds: ImageJobId[] = [];
  for (const shortcode of imageCodes) {
    const scheduled = await persistImageProcessingSubmission(db, {
      id: shortcode,
      kinds: ["describe_image", "subject_lift", "identify_image"],
      submission: { id: submission.id, publicId: submission.publicId },
      runId,
    });
    jobIds.push(...scheduled.jobIds);
  }
  const wokeCloudJobs = await hasDueCloudImageJobs(db, jobIds);
  if (wokeCloudJobs) await wakeCloudImageJobsAfterCommit(db);
  return { ...submission, wokeCloudJobs };
}
