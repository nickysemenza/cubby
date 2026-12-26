import { imageProcessingStatusOutput } from "@cubby/schemas/image-processing";

import { imageProcessingContract } from "~/domains/image-processing/image-processing.contract";
import { wakeCloudImageJobsAfterCommit } from "~/domains/image-processing/server/repo/cloud-image-wake";
import {
  getImageProcessingReadProjection,
  releaseAssignedImageProcessingJob,
  renewAssignedImageProcessingLease,
} from "~/domains/image-processing/server/repo/image-processing";
import {
  persistImageProcessingSubmission,
  persistAppleImageDescriptionSubmission,
} from "~/domains/image-processing/server/repo/image-processing-submission";
import {
  pullCompanionImageProcessing,
  completeAssignedCompanionImageProcessing,
} from "~/domains/image-processing/server/service/image-processing.service";
import { retryImageProcessingFailures } from "~/domains/image-processing/server/service/image-processing.service";
import { imageAnalysisHistory } from "~/domains/image/server/repo/image-analysis-history";
import { confirmImageDescription } from "~/domains/image/server/repo/image-description-confirmation";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const imageProcessingHandlers = implementOperationDomain(
  imageProcessingContract,
  {
    // The WebSocket route performs the same parsed-message admission. Returning
    // null is intentional: a command is leased only after a capable device is
    // selected, never as a side effect of a validation probe.
    pull: async (context, input) =>
      pullCompanionImageProcessing(
        context.db,
        input,
        context.actorContext.userId,
      ),
    complete: async (context, input) =>
      completeAssignedCompanionImageProcessing(
        context.db,
        input,
        context.actorContext.userId,
      ),
    release: async (context, input) => ({
      released: await releaseAssignedImageProcessingJob(context.db, {
        ...input,
        userId: context.actorContext.userId,
      }),
    }),
    renew: async (context, input) =>
      renewAssignedImageProcessingLease(context.db, {
        ...input,
        userId: context.actorContext.userId,
      }),
    confirmDescription: async (context, input) =>
      confirmImageDescription(
        context.db,
        {
          ...input,
          imageId: await resolveOrThrow(context.db, "image", input.id),
        },
        context.actorContext.userId,
      ),
    status: async (context, input) => {
      const row = await getImageProcessingReadProjection(
        context.db,
        await resolveOrThrow(context.db, "image", input.id),
      );
      const [result] = await publicFieldEnvelopeRows({
        db: context.db,
        entity: "image",
        schema: imageProcessingStatusOutput,
        rows: [{ ...row, id: input.id }],
      });
      if (!result) throw new Error("Image processing status unavailable");
      return result;
    },
    analyses: async (context, input) => imageAnalysisHistory(context.db, input),
    retry: async (context, input) => {
      const result = await retryImageProcessingFailures(context.db, input);
      await wakeCloudImageJobsAfterCommit(context.db);
      return result;
    },
    schedule: async (context, input) => {
      const result = await persistImageProcessingSubmission(context.db, {
        ...input,
        reidentify: true,
      });
      await wakeCloudImageJobsAfterCommit(context.db);
      return result;
    },
    evaluateAppleDescription: async (context, input) =>
      persistAppleImageDescriptionSubmission(context.db, input),
  },
);
