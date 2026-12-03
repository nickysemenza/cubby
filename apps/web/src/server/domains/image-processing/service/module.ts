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
import { defineModule, definePass } from "~/server/kernel/api";
const metadataPass = definePass({
  continuation: true,
  name: "image.metadata",
  async run(db, cursor, claim) {
    const { parseEntityId } = await import("@cubby/schemas/identifiers");
    const { imageId } = z.object({ imageId: z.string() }).parse(cursor);
    try {
      await (
        await import("~/server/domains/image/service/image-metadata-extraction.service")
      ).extractAndStoreImageMetadata(
        db,
        parseEntityId("image", imageId),
        undefined,
        claim.fenced,
      );
    } catch (error) {
      const { AskUnknownError, AskAbandonedError } =
        await import("~/server/kernel/api");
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
    output: await (
      await import("~/server/domains/image/service/image-metadata-extraction.service")
    ).produceImageMetadata(input),
  }),
};
const imageProcessor: typeof imageProcessAsk = {
  ...imageProcessAsk,
  stopAfterAutomaticRetry: true,
  async executeClaim(db, input, claim) {
    const { parseEntityId } = await import("@cubby/schemas/identifiers");
    await (
      await import("./dispatch")
    ).dispatchImageProcessingWakeup(
      db,
      parseEntityId("imageJob", input.receiptId),
      { runnerClaim: claim },
    );
  },
  async exhausted(db, askId, reason) {
    await (
      await import("~/server/domains/image-processing/repo/image-processing")
    ).failCurrentImageAsk(db, askId, reason ?? "attempts_exhausted");
  },
};
const liftProcessor: typeof imageLiftAsk = {
  ...imageLiftAsk,
  async executeClaim(db, input, claim) {
    await (
      await import("./dispatch")
    ).finishDeviceOpportunity(db, input.receiptId, claim);
  },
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
