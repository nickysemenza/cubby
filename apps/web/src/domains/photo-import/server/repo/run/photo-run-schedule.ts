import type { RunId } from "@cubby/schemas/identifiers";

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
  for (const shortcode of imageCodes)
    await persistImageProcessingSubmission(db, {
      id: shortcode,
      kinds: ["describe_image", "subject_lift", "identify_image"],
      submission: { id: submission.id, publicId: submission.publicId },
      runId,
    });
  return submission;
}
