import { AsyncLocalStorage } from "node:async_hooks";

import {
  type AiTokenUsage,
  createAiModelPricing,
  estimateAiUsageCost,
  priceAiUsage,
  quoteAiDecisionRequest,
  quoteAiChatRequest,
} from "@cubby/shared/ai/pricing";
import { createLogger } from "@cubby/worker-tracing";

import { getTestAiGateway } from "~/server/cf-env";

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

const decisionPricing = new AsyncLocalStorage<
  Awaited<ReturnType<typeof pricing.current>>
>();

/** Load the remote catalog before opening the caller's transaction. */
export async function withDecisionPricing<T>(
  work: () => Promise<T>,
): Promise<T> {
  const existing = decisionPricing.getStore();
  if (existing !== undefined) return work();
  return decisionPricing.run(await pricing.current(), work);
}

/** Unknown prices or full billing bounds cannot authorize metered inference. */
export async function quoteAiDecisionRequestUsd(
  request: Parameters<typeof quoteAiDecisionRequest>[1],
) {
  const catalog = decisionPricing.getStore();
  return quoteAiDecisionRequest(
    catalog === undefined ? await pricing.current() : catalog,
    request,
  );
}

/** Unknown chat prices or complete billing bounds refuse paid transmission. */
export async function quoteAiChatRequestUsd(
  request: Parameters<typeof quoteAiChatRequest>[1],
) {
  return quoteAiChatRequest(await pricing.current(), request);
}

export async function snapshotAiUsagePrice(
  provider: string,
  model: string,
  usage: AiTokenUsage,
) {
  return priceAiUsage(await pricing.current(), provider, model, usage);
}
