import {
  AI_MODELS,
  type AiModelId,
  getAiModelConfig,
  supportedChatModelSchema,
  tiersForChatModel,
} from "@cubby/schemas/values/ai/models";

/** Historical usage retains the served model. A shared model cannot distinguish two requested tiers. */
export function usageModelTier(model: string): string {
  if (!Object.hasOwn(AI_MODELS, model)) return "unknown";
  // SAFETY: the own-key check names exactly one declared model.
  const row = getAiModelConfig(model as AiModelId);
  if (row.role === "retired")
    return typeof row.served === "string" ? row.served : row.served.join("/");
  const chat = supportedChatModelSchema.safeParse(model);
  return chat.success ? tiersForChatModel(chat.data).join("/") : row.role;
}
