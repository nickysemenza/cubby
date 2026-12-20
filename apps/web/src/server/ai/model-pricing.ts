import type { AiModelPricingItem, AiModelPricingOut } from "@cubby/schemas/ai";
import {
  AI_MODELS,
  type AiModelId,
  supportedChatModelSchema,
  tiersForChatModel,
  workersAiNeuronsPerMillionInputTokens,
} from "@cubby/schemas/values/ai/models";
import type { AiModelPricingSnapshot } from "@cubby/schemas/values/ai/pricing";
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

function mapPiCost(
  cost: PiModelCost,
): Pick<
  AiModelPricingItem,
  | "inputPerMillion"
  | "outputPerMillion"
  | "cacheReadPerMillion"
  | "cacheWritePerMillion"
  | "tiers"
> {
  const tiers: AiModelPricingItem["tiers"] = [];
  for (const tier of cost.tiers ?? []) {
    const inputPerMillion = finiteRate(tier.input);
    const outputPerMillion = finiteRate(tier.output);
    if (
      !Number.isSafeInteger(tier.inputTokensAbove) ||
      tier.inputTokensAbove < 0 ||
      inputPerMillion === null ||
      outputPerMillion === null
    ) {
      continue;
    }
    tiers.push({
      inputTokensAbove: tier.inputTokensAbove,
      inputPerMillion,
      outputPerMillion,
      cacheReadPerMillion: finiteRate(tier.cacheRead),
      cacheWritePerMillion: finiteRate(tier.cacheWrite),
    });
  }
  return {
    inputPerMillion: finiteRate(cost.input),
    outputPerMillion: finiteRate(cost.output),
    cacheReadPerMillion: finiteRate(cost.cacheRead),
    cacheWritePerMillion: finiteRate(cost.cacheWrite),
    tiers,
  };
}

function mapCatalogCost(
  cost: NonNullable<
    NonNullable<AiModelPricingSnapshot["pricing"]>[AiModelId]["cost"]
  >,
): Pick<
  AiModelPricingItem,
  | "inputPerMillion"
  | "outputPerMillion"
  | "cacheReadPerMillion"
  | "cacheWritePerMillion"
  | "tiers"
> {
  const tiers: AiModelPricingItem["tiers"] = [];
  for (const tier of cost.tiers ?? []) {
    if (tier.tier.type !== "context") continue;
    const inputPerMillion = finiteRate(tier.input);
    const outputPerMillion = finiteRate(tier.output);
    if (
      !Number.isSafeInteger(tier.tier.size) ||
      tier.tier.size < 0 ||
      inputPerMillion === null ||
      outputPerMillion === null
    ) {
      continue;
    }
    tiers.push({
      inputTokensAbove: tier.tier.size,
      inputPerMillion,
      outputPerMillion,
      cacheReadPerMillion: finiteRate(tier.cache_read),
      cacheWritePerMillion: finiteRate(tier.cache_write),
    });
  }
  return {
    inputPerMillion: finiteRate(cost.input),
    outputPerMillion: finiteRate(cost.output),
    cacheReadPerMillion: finiteRate(cost.cache_read),
    cacheWritePerMillion: finiteRate(cost.cache_write),
    tiers,
  };
}

function activeRoleOf(
  role: (typeof AI_MODELS)[AiModelId]["role"],
): AiModelPricingItem["role"] | null {
  return role === "retired" ? null : role;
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
    const role = activeRoleOf(declaration.role);
    if (!role) continue;

    const piCost = piCostFor(id);
    const catalogRow = snapshot.pricing?.[id] ?? null;
    const catalogCost =
      catalogRow?.provider === declaration.provider ? catalogRow.cost : null;

    let rates: ReturnType<typeof mapPiCost>;
    let pricingSource: AiModelPricingItem["pricingSource"];
    if (piCost) {
      rates = mapPiCost(piCost);
      pricingSource =
        rates.inputPerMillion !== null || rates.outputPerMillion !== null
          ? "pi_sdk"
          : null;
    } else if (catalogCost) {
      rates = mapCatalogCost(catalogCost);
      pricingSource =
        rates.inputPerMillion !== null || rates.outputPerMillion !== null
          ? (snapshot.sources[id] ?? "models.dev")
          : null;
    } else {
      rates = {
        inputPerMillion: null,
        outputPerMillion: null,
        cacheReadPerMillion: null,
        cacheWritePerMillion: null,
        tiers: [],
      };
      pricingSource = null;
    }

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
