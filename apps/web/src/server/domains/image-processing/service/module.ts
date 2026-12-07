import { parseEntityId } from "@cubby/schemas/identifiers";
import { z } from "zod";

import {
  deviceImageAsk,
  cloudImageAsk,
  imageProcessAsk,
  imageLiftAsk,
  imageExecutionEvidence,
  imageMetadataAsk,
  imageObservationEvidence,
} from "~/server/domains/image-processing/module";
import { failCurrentImageAsk } from "~/server/domains/image-processing/repo/image-processing";
import {
  extractAndStoreImageMetadata,
  produceImageMetadata,
} from "~/server/domains/image/service/image-metadata-extraction.service";
import { AskUnknownError, AskAbandonedError } from "~/server/kernel/api";
import { defineModule, definePass } from "~/server/kernel/declare";

import { dispatchImageProcessingWakeup } from "./dispatch";
const metadataPass = definePass({
  continuation: true,
  ephemeral: true,
  gateLane: "catalog",
  name: "image.metadata",
  async run(db, cursor, claim) {
    const { imageId } = z.object({ imageId: z.string() }).parse(cursor);
    try {
      await extractAndStoreImageMetadata(
        db,
        parseEntityId("image", imageId),
        undefined,
        claim.fenced,
      );
    } catch (error) {
      if (error instanceof AskAbandonedError) return { cursor, done: true };
      if (error instanceof AskUnknownError)
        return {
          cursor,
          done: false,
          availableAt: null,
          waitCause: "in_flight",
        };
      throw error;
    }
    return { cursor, done: true };
  },
});
const metadataProducer: typeof imageMetadataAsk = {
  ...imageMetadataAsk,
  produce: async (input) => ({
    output: await produceImageMetadata(input),
  }),
};
const imageProcessor: typeof imageProcessAsk = {
  ...imageProcessAsk,
  stopAfterAutomaticRetry: true,
  async executeClaim(db, input, claim) {
    await dispatchImageProcessingWakeup(
      db,
      parseEntityId("imageJob", input.receiptId),
      { runnerClaim: claim },
    );
  },
  async exhausted(db, askId, reason) {
    await failCurrentImageAsk(db, askId, reason ?? "attempts_exhausted");
  },
};
const liftProcessor: typeof imageLiftAsk = {
  ...imageLiftAsk,
  exhausted: imageProcessor.exhausted,
};
export const imageKernelModule = defineModule({
  name: "image",
  asks: [
    deviceImageAsk,
    cloudImageAsk,
    imageProcessor,
    liftProcessor,
    metadataProducer,
  ],
  evidence: [imageExecutionEvidence, imageObservationEvidence],
  passes: [metadataPass],
  machinery: [
    { entity: "image", owning: null, fields: false, quality: false },
    { entity: "imageJob", owning: null, fields: false, quality: false },
  ],
});
