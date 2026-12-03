import { productStreams } from "~/integrations/tanstack-query/generated/domains/productStreams.gen";

export const backfillProductUpcImagesStream = (signal?: AbortSignal) =>
  productStreams.backfillUPCImages.open(undefined, { signal });
