import type { AiModelPricingItem, AiModelPricingOut } from "@cubby/schemas/ai";
import {
  AI_MODELS,
  type AiModelId,
  supportedChatModelSchema,
  tiersForChatModel,
  workersAiNeuronsPerMillionInputTokens,
} from "@cubby/schemas/values/ai/models";
import type {
  AiModelPricingSnapshot,
  AiModelPricing,
} from "@cubby/schemas/values/ai/pricing";
import { recordKeys } from "@cubby/schemas/values/record";
import type { Api, Model } from "@earendil-works/pi-ai";

import { getPiModelStandardCost } from "~/server/ai/pi-providers";
import { currentAiModelPricingSnapshot } from "~/server/ai/pricing";

type PiModelCost = Model<Api>["cost"];

function finiteRate(value: number | undefined | null): number | null {
  return value !== undefined &&
    value !== null &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : null;
}

function mapRates(
  pi: PiModelCost | null,
  catalog: AiModelPricing[AiModelId]["cost"],
) {
  const tiers: AiModelPricingItem["tiers"] = [];
  for (const tier of (pi ?? catalog)?.tiers ?? []) {
    if ("tier" in tier && tier.tier.type !== "context") continue;
    const inputTokensAbove =
      "tier" in tier ? tier.tier.size : tier.inputTokensAbove;
    const inputPerMillion = finiteRate(tier.input);
    const outputPerMillion = finiteRate(tier.output);
    if (
      !Number.isSafeInteger(inputTokensAbove) ||
      inputTokensAbove < 0 ||
      inputPerMillion === null ||
      outputPerMillion === null
    )
      continue;
    tiers.push({
      inputTokensAbove,
      inputPerMillion,
      outputPerMillion,
      cacheReadPerMillion: finiteRate(
        "tier" in tier ? tier.cache_read : tier.cacheRead,
      ),
      cacheWritePerMillion: finiteRate(
        "tier" in tier ? tier.cache_write : tier.cacheWrite,
      ),
    });
  }
  return {
    inputPerMillion: finiteRate((pi ?? catalog)?.input),
    outputPerMillion: finiteRate((pi ?? catalog)?.output),
    cacheReadPerMillion: finiteRate(pi ? pi.cacheRead : catalog?.cache_read),
    cacheWritePerMillion: finiteRate(pi ? pi.cacheWrite : catalog?.cache_write),
    tiers,
  };
}

/**
 * Pure projection of Cubby's active model registry onto standard USD rates.
 * Mirrors runtime billing precedence:
 * - Chat models and OpenAI Decisions read `pi_sdk` first (`usage.ts` keeps
 *   their SDK rate snapshots); they stay priced even when `models.dev` is down.
 * - All other active models read the live `models.dev` snapshot (including
 *   verified Workers AI fallbacks when the catalog responds without them).
 * Missing, non-finite, or negative rates become `null`, never `0`.
 */
export function buildAiModelPricingOut(
  snapshot: AiModelPricingSnapshot,
  piCostFor: (id: AiModelId) => PiModelCost | null = getPiModelStandardCost,
): AiModelPricingOut {
  const items: AiModelPricingItem[] = [];
  for (const id of recordKeys(AI_MODELS)) {
    const declaration = AI_MODELS[id];
    const { role } = declaration;
    if (role === "retired") continue;

    const piCost = piCostFor(id);
    const catalogRow = snapshot.pricing?.[id] ?? null;
    const catalogCost =
      catalogRow?.provider === declaration.provider ? catalogRow.cost : null;

    const rates = mapRates(piCost, catalogCost);
    const pricingSource =
      rates.inputPerMillion === null && rates.outputPerMillion === null
        ? null
        : piCost
          ? "pi_sdk"
          : (snapshot.sources[id] ?? "models.dev");
    const chatModel = supportedChatModelSchema.safeParse(id);
    items.push({
      model: id,
      provider: declaration.provider,
      role,
      ...rates,
      pricingSource,
      chatTiers: chatModel.success ? tiersForChatModel(chatModel.data) : [],
      vision: "vision" in declaration ? declaration.vision : null,
      neuronsPerMillionInputTokens: workersAiNeuronsPerMillionInputTokens(id),
    });
  }

  return {
    items,
    catalogAvailable: snapshot.pricing !== null,
  };
}

/** Read current standard USD token rates for every active declared model. */
export async function listAiModelPricing(): Promise<AiModelPricingOut> {
  return buildAiModelPricingOut(await currentAiModelPricingSnapshot());
}
