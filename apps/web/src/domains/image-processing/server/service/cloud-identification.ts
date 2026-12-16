import type { ImageId, ImageJobId, RunId } from "@cubby/schemas/identifiers";
import {
  IMAGE_IDENTIFICATION_MODEL,
  IMAGE_IDENTIFICATION_PROMPT_REVISION,
  IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-identification";
import { providerFor } from "@cubby/schemas/values/ai/models";

import { completeImageProcessingJob } from "~/domains/image-processing/server/repo/image-processing";
import { identifyOriginalImage } from "~/domains/image/server/service/image-identification.service";
import type { Database } from "~/server/db";

/** Decisions are persisted only inside the current source/lease adoption transaction. */
export async function completeCloudImageIdentification(
  db: Database,
  input: {
    jobId: ImageJobId;
    attemptId: string;
    imageId: ImageId;
    runId: RunId | null;
    onProviderResult?: () => void;
  },
): Promise<boolean> {
  const { result, cached, fingerprint } = await identifyOriginalImage(db, {
    imageId: input.imageId,
    attemptId: input.attemptId,
    runId: input.runId ?? undefined,
    onProviderResult: input.onProviderResult,
  });
  if (!cached) input.onProviderResult?.();
  const provider = providerFor(IMAGE_IDENTIFICATION_MODEL);
  const completion = await completeImageProcessingJob(db, {
    result: {
      jobId: input.jobId,
      attemptId: input.attemptId,
      completedAt: new Date().toISOString(),
      outcome: {
        kind: "identify_image",
        status: "completed",
        identification: result,
      },
    },
    identificationAnalysis: {
      provider,
      model: IMAGE_IDENTIFICATION_MODEL,
      promptRevision: IMAGE_IDENTIFICATION_PROMPT_REVISION,
      resultSchemaRevision: IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
      inputFingerprint: fingerprint,
    },
    runtime: {
      provider,
      model: IMAGE_IDENTIFICATION_MODEL,
      feature: "image-identification",
    },
  });
  return completion.adopted;
}
