import {
  RETRY_IMAGE_PROCESSING_MAX_ADDITIONAL_IMAGES,
  imageAnalysisHistoryInput,
  imageAnalysisHistoryOutput,
  retryImageProcessingInput,
  retryImageProcessingOutput,
} from "@cubby/schemas/activity";
import {
  pullCompanionImageProcessingInput,
  pullCompanionImageProcessingOutput,
  completeCompanionImageProcessingInput,
  completeCompanionImageProcessingOutput,
  releaseCompanionImageProcessingInput,
  releaseCompanionImageProcessingOutput,
  renewCompanionImageProcessingInput,
  renewCompanionImageProcessingOutput,
  evaluateAppleImageDescriptionInput,
  evaluateAppleImageDescriptionOutput,
  confirmImageDescriptionInput,
  imageDescriptionCorrection,
  imageProcessingStatusInput,
  imageProcessingStatusOutput,
  scheduleImageProcessingInput,
  scheduleImageProcessingOutput,
} from "@cubby/schemas/image-processing";

import { defineContract, mutation, query } from "~/contracts/define";

/**
 * The native annotations deliberately anchor the companion's generated client
 * aliases. WebSocket transport is a delivery detail; these operations expose
 * the same durable job state to every supported client.
 */
export const imageProcessingContract = defineContract(
  "imageProcessing",
  {
    pull: mutation({
      native: { method: "pullCompanionImageProcessing" },
      exposure: "view",
      note: "Native companion job lease plumbing",
      input: pullCompanionImageProcessingInput,
      output: pullCompanionImageProcessingOutput,
    }),
    complete: mutation({
      native: { method: "completeCompanionImageProcessing" },
      exposure: "view",
      note: "Native companion job result upload",
      input: completeCompanionImageProcessingInput,
      output: completeCompanionImageProcessingOutput,
      invalidates: ["image", "product"],
    }),
    release: mutation({
      native: { method: "releaseCompanionImageProcessing" },
      exposure: "view",
      note: "Native companion job lease release",
      input: releaseCompanionImageProcessingInput,
      output: releaseCompanionImageProcessingOutput,
    }),
    renew: mutation({
      native: { method: "renewCompanionImageProcessing" },
      exposure: "view",
      note: "Native companion job lease renewal",
      input: renewCompanionImageProcessingInput,
      output: renewCompanionImageProcessingOutput,
    }),
    analyses: query({
      native: { method: "imageAnalyses" },
      exposure: "view",
      input: imageAnalysisHistoryInput,
      output: imageAnalysisHistoryOutput,
      cache: { tags: [["image"]] },
    }),
    retry: mutation({
      native: { method: "retryImageProcessing" },
      exposure: "capability",
      description: `Retry failed current steps for the specified images as one submission. Supply up to ${RETRY_IMAGE_PROCESSING_MAX_ADDITIONAL_IMAGES} additional images to retry a group and a stable operationId to replay its receipt.`,
      command: { label: "Retry failed image processing", confirmation: null },
      input: retryImageProcessingInput,
      output: retryImageProcessingOutput,
      invalidates: ["image"],
    }),
    confirmDescription: mutation({
      exposure: "capability",
      description:
        "Confirm an Image description for its current content hash. This changes selected text only; model analysis remains evidence.",
      input: confirmImageDescriptionInput,
      output: imageDescriptionCorrection,
      invalidates: ["image", "product"],
    }),
    status: query({
      native: { method: "imageProcessingStatus" },
      exposure: "capability",
      description:
        "An image's durable description and transparent-cutout processing status.",
      input: imageProcessingStatusInput,
      output: imageProcessingStatusOutput,
      cache: { tags: [["image"]] },
    }),
    schedule: mutation({
      exposure: "capability",
      description:
        "Ensure work exists for the current verified image. Omitting kinds requests a cloud description, subject-lift cutout, and Clef Product identification. Retained results are reused, except that a Product identification from an earlier model runs again on the current one; the earlier suggestions stay readable until it finishes. A subject-lift cutout from an earlier processor revision also runs again, and the earlier cutout stays displayed until it finishes. Cloud descriptions use included funding by default. Clef uses the Workers AI allowance and approved overage. Identification saves unconfirmed suggestions without changing inventory.",
      input: scheduleImageProcessingInput,
      output: scheduleImageProcessingOutput,
      invalidates: ["image"],
    }),
    evaluateAppleDescription: mutation({
      input: evaluateAppleImageDescriptionInput,
      output: evaluateAppleImageDescriptionOutput,
      invalidates: ["image"],
    }),
  },
  { exposure: "internal", mcpToolGroup: "image" },
);
