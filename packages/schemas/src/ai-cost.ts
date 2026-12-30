import { z } from "zod";
export { aiCostEvidenceSchema } from "@cubby/schemas/values/ai/pricing";
import { aiCostEvidenceSchema } from "@cubby/schemas/values/ai/pricing";
export const aiUsageStatus = z.enum(["succeeded", "failed"]);
export const aiCacheStatus = z
  .enum(["hit", "miss"])
  .meta({ id: "AiCacheStatus" });
export const aiUsageCacheStatus = z.enum(["hit", "miss", "none"]);

/** Non-negative integer token counts for a model turn or aggregated total. */
export const aiTokenUsageFields = {
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
};

/** Nullable integer token counts for historical or partially-reported usage rows. */
export const nullableAiTokenUsageFields = {
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  cacheReadTokens: z.number().int().nullable(),
  cacheWriteTokens: z.number().int().nullable(),
};

/** Queue/telemetry token counts where prompt-cache fields remain optional for forward compatibility. */
export const optionalNullableAiTokenUsageFields = {
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cacheReadTokens: z.number().int().nonnegative().nullable().optional(),
  cacheWriteTokens: z.number().int().nonnegative().nullable().optional(),
};

export const aiCallCostFields = {
  standardCost: z.number().nullable(),
  chargedCost: z.number().nullable(),
  costEvidence: aiCostEvidenceSchema.nullable(),
};
export const aiCostSummaryFields = {
  standardCost: z.number(),
  chargedCost: z.number(),
  standardUnpricedCount: z.number().int().nonnegative(),
  chargedUnpricedCount: z.number().int().nonnegative(),
  savings: z.number(),
  comparedCalls: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  /**
   * Failed calls that reported no usage; excluded from the unpriced counts.
   * Optional because stored cookbook extraction reports predate it.
   */
  failedWithoutUsageCount: z.number().int().nonnegative().optional(),
  billingReasons: z.array(aiCostEvidenceSchema.shape.billingReason).optional(),
  standardComplete: z.boolean().optional(),
  chargedComplete: z.boolean().optional(),
};

/** Individual AI calls roll up into daily totals after this long. */
export const AI_USAGE_RAW_RETENTION_DAYS = 14;
