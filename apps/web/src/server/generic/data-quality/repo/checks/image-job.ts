import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { sql } from "drizzle-orm";

import { imageProcessingJob } from "~/server/db/retained-tables";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadImageJobQualityRecords = qualityCheck.records(
  "imageJob",
  imageProcessingJob,
  {
    state: imageProcessingJob.state,
    supersededAt: imageProcessingJob.supersededAt,
    lastError: imageProcessingJob.lastError,
    resultReason: sql<
      string | null
    >`nullif(${imageProcessingJob.result}->>'reason', '')`,
    imageContentType: sql<
      string | null
    >`(SELECT img."contentType" FROM "Image" img WHERE img."id" = ${imageProcessingJob.imageId})`,
  },
);

/** Bump when the rules or their declared scoring metadata change. */
const IMAGE_JOB_QUALITY_RULES_VERSION = 3;

type ImageJobQualityRecord = Awaited<
  ReturnType<typeof loadImageJobQualityRecords>
>[number];

export const imageJobChecks = defineStoredEntityChecks({
  entity: "imageJob",
  table: imageProcessingJob,
  rulesVersion: IMAGE_JOB_QUALITY_RULES_VERSION,
  load: loadImageJobQualityRecords,
  checks: {
    imagejob_display_image: qualityCheck.when(
      (record: ImageJobQualityRecord) =>
        record.imageContentType !== PDF_CONTENT_TYPE,
      qualityCheck.hasImage,
    ),
    // Waiting or leased work is operational state, not a quality gap.
    image_job_failed: qualityCheck.observed<ImageJobQualityRecord>(
      (record) =>
        record.supersededAt !== null ||
        record.state !== imageProcessingJobState.enum.failed,
    ),
    image_job_unexplained_skip: qualityCheck.observed<ImageJobQualityRecord>(
      (record) =>
        record.state !== imageProcessingJobState.enum.skipped ||
        record.lastError !== null ||
        record.resultReason !== null,
    ),
  },
});
