import type { RunId, ImageJobId, ImageId } from "@cubby/schemas/identifiers";
import type { ImageProcessingJobKind } from "@cubby/schemas/image-processing";

import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/server/domains/image-processing/repo/processor-policy";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  getUploadedImageProcessingSource,
  createImageProcessingJob,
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
): Promise<ImageJobId[]> {
  const jobIds: ImageJobId[] = [];
  for (const kind of new Set(kinds)) {
    const id = await createImageProcessingJob(db, {
      imageId,
      kind,
      sourceContentHash,
      processorRevision: PROCESSORS[kind],
      runId,
    });
    if (id) jobIds.push(id);
  }
  return jobIds;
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
    if (!source)
      throw new Error("Image must be uploaded and integrity-verified first");
    return schedule(tx, source, await readImageSubmissionJobIds(tx, imageId));
  });
}

export async function persistImageProcessingSubmission(
  db: Database,
  input: {
    id: string;
    kinds: readonly ImageProcessingJobKind[];
    automatic?: boolean;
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
