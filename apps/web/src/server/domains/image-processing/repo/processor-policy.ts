import {
  IMAGE_IDENTIFICATION_MODEL,
  IMAGE_IDENTIFICATION_PROMPT_REVISION,
  IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-identification";
import {
  type ImageProcessingJobKind,
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-processing";

import { preferredImageDescriptionPolicy } from "./description-policy";

export const IMAGE_DEVICE_ASK_FEATURE = "image.device";
export const IMAGE_CLOUD_ASK_FEATURE = "image.cloud";

// Cloud eligibility no longer gates Apple subject lifting; prior skipped work can be rescheduled.
export const IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION = 2;
// Revision 2 changes eligibility, not the cutout format or algorithm.
export const compatibleSubjectLiftOutputs = [
  1,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
];

/**
 * The revision records the model, provider, prompt, schema and rendition
 * contract that produced an analysis. Current jobs retain their accepted result.
 */
function stableProcessorRevision(identity: string): number {
  let hash = 0x811c9dc5;
  for (const character of identity) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 2_000_000_000 || 1;
}

export const IMAGE_DESCRIPTION_PROCESSOR_REVISION = stableProcessorRevision(
  [
    "cloud",
    preferredImageDescriptionPolicy.provider,
    preferredImageDescriptionPolicy.model,
    preferredImageDescriptionPolicy.promptRevision,
    preferredImageDescriptionPolicy.resultSchemaRevision,
    `orientation-rendition-v${preferredImageDescriptionPolicy.normalizationRevision}`,
  ].join("/"),
);
/** Separate identity keeps opt-in Apple evaluations from replacing cloud work. */
export const IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION =
  stableProcessorRevision(
    [
      "apple",
      IMAGE_DESCRIPTION_PROMPT_REVISION,
      IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
      "actual-image-description-v1",
    ].join("/"),
  );

export const IMAGE_IDENTIFICATION_PROCESSOR_REVISION = stableProcessorRevision(
  [
    "cloud",
    IMAGE_IDENTIFICATION_MODEL,
    IMAGE_IDENTIFICATION_PROMPT_REVISION,
    IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
  ].join("/"),
);

/**
 * Companions take subject lifts and explicit Apple comparisons. The server
 * runs identification and the default description.
 */
export function imageProcessingLane(job: {
  kind: ImageProcessingJobKind;
  processorRevision: number;
}): "cloud" | "device" {
  if (job.kind === "subject_lift") return "device";
  if (
    job.kind === "describe_image" &&
    job.processorRevision === IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION
  )
    return "device";
  return "cloud";
}
