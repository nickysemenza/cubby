import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { sql } from "drizzle-orm";

import { imageProcessingJob } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadImageJobQualityRecords = qualityRecords(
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

export const imageJobChecks = defineStoredEntityChecks({
  entity: "imageJob",
  table: imageProcessingJob,
  rulesVersion: IMAGE_JOB_QUALITY_RULES_VERSION,
  load: loadImageJobQualityRecords,
  facts: { supersededAt: "replacement job" },
  checks: {
    // Waiting or leased work is operational state, not a quality gap.
    image_job_failed: {
      pass: {
        any: [
          { supersededAt: present },
          { state: not(imageProcessingJobState.enum.failed) },
        ],
      },
    },
    image_job_unexplained_skip: {
      pass: {
        any: [
          { state: not(imageProcessingJobState.enum.skipped) },
          { lastError: present },
          { resultReason: present },
        ],
      },
    },
  },
});
