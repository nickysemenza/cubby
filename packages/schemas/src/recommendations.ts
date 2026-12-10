import { z } from "zod";
import { productShortcode } from "./identifiers";
import { relatednessOutSchema } from "./relatedness";

z.globalRegistry.add(relatednessOutSchema, {
  ...z.globalRegistry.get(relatednessOutSchema),
  id: "RecommendationWorkbenchOut",
});

/** The keeper and incoming Product of a two-product merge preview. */
export const productMergePairInput = z.object({
  keepId: productShortcode,
  mergeId: productShortcode,
});

const productMergeDecision = z.object({
  field: z.string(),
  keeper: z.string(),
  incoming: z.string(),
  result: z.string(),
  action: z.enum(["keep", "fill", "combine", "dedupe"]),
});
export const productMergePreview = z.object({
  decisions: z.array(productMergeDecision),
  blockers: z.array(z.string()),
});
