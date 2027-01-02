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
  },
);

const FINISHED_IMAGE_JOB_STATES = [
  imageProcessingJobState.enum.ready,
  imageProcessingJobState.enum.skipped,
  imageProcessingJobState.enum.failed,
] as const;

/** Bump when the rules or their declared scoring metadata change. */
const IMAGE_JOB_QUALITY_RULES_VERSION = 4;

export const imageJobChecks = defineStoredEntityChecks({
  entity: "imageJob",
  table: imageProcessingJob,
  rulesVersion: IMAGE_JOB_QUALITY_RULES_VERSION,
  load: loadImageJobQualityRecords,
  facts: { supersededAt: "replacement job" },
  checks: {
    // Waiting, queued, or leased jobs have not finished yet, so they stay
    // unscored (blank) until they reach a terminal state. Superseded jobs are
    // replaced history and neither fail nor claim 100/100.
    image_job_failed: {
      when: {
        supersededAt: null,
        state: FINISHED_IMAGE_JOB_STATES,
      },
      pass: {
        state: not(imageProcessingJobState.enum.failed),
      },
    },
    image_job_unexplained_skip: {
      when: {
        supersededAt: null,
        state: imageProcessingJobState.enum.skipped,
      },
      pass: {
        any: [{ lastError: present }, { resultReason: present }],
      },
    },
  },
});
