import {
  type AiTokenUsage,
  createAiModelPricing,
  estimateAiUsageCost,
  priceAiUsage,
} from "@cubby/schemas/values/ai/pricing";

import { getTestAiGateway } from "~/server/cf-env";
import { createLogger } from "~/server/observability/log";

const log = createLogger("ai/models");

// One live catalog per isolate: a request at a time, a success reused for its
// TTL, and a failure answered as unpriced until its backoff ends.
const pricing = createAiModelPricing({
  // The harness owns catalog transport too; pricing and paid admission still
  // use the official client and the same unknown-price refusal.
  fetch: (input, init) => {
    const gateway = getTestAiGateway();
    return gateway ? gateway.fetch(input, init) : fetch(input, init);
  },
  onError: (error) => {
    // Never fail the caller: pricing is telemetry, and an unpriced row is
    // already a visible state on the /ai Usage tab.
    log.error("models.dev pricing catalog unavailable", { error });
  },
});

/**
 * What one recorded call cost, or `null` when the model is unknown, the
 * recorded provider disagrees with it, no token counts were reported, or the
 * live catalog cannot price the exact token classes (including while it is
 * unavailable). See `estimateAiUsageCost`.
 */
export async function estimateAiUsageCostUsd(
  provider: string,
  model: string,
  usage: AiTokenUsage,
): Promise<number | null> {
  return estimateAiUsageCost(await pricing.current(), provider, model, usage);
}

export async function snapshotAiUsagePrice(
  provider: string,
  model: string,
  usage: AiTokenUsage,
) {
  return priceAiUsage(await pricing.current(), provider, model, usage);
}

/** Current live models.dev pricing snapshot paired with per-model rate provenance. */
export async function currentAiModelPricingSnapshot() {
  return pricing.currentSnapshot();
}
