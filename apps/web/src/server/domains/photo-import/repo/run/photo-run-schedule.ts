import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import { createImageProcessingSubmission } from "~/server/domains/image-processing/repo/image-processing-history";
import { persistImageProcessingSubmission } from "~/server/domains/image-processing/repo/image-processing-submission";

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
