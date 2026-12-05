import {
  CHAT_TIER_MODELS,
  VISION_DECISION_MODEL,
} from "@cubby/shared/ai/models";

/** Historical usage retains the served model. A shared model cannot distinguish two requested tiers. */
export function usageModelTier(model: string): string {
  if (model === VISION_DECISION_MODEL) return "decision";
  const tiers = Object.entries(CHAT_TIER_MODELS).filter(
    ([, models]) => models.openai === model || models.anthropic === model,
  );
  return tiers.map(([tier]) => tier).join("/") || "unknown";
}
