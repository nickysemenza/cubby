import {
  CHAT_TIER_MODELS,
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
  FAST_VISION_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";

/** Historical usage retains the served model. A shared model cannot distinguish two requested tiers. */
export function usageModelTier(model: string): string {
  if (model === VISION_DECISION_MODEL || model === FAST_VISION_DECISION_MODEL)
    return "decision";
  if (model === EXTRACTION_MODEL || model === EXTRACTION_ESCALATION_MODEL)
    return "extraction";
  const tiers = Object.entries(CHAT_TIER_MODELS).filter(
    ([, models]) => models.openai === model || models.anthropic === model,
  );
  return tiers.map(([tier]) => tier).join("/") || "unknown";
}
