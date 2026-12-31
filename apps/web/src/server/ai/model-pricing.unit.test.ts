import { aiModelPricingInput, aiModelPricingOut } from "@cubby/schemas/ai";
import {
  AI_MODELS,
  CHAT_CLASSIFIER_MODEL,
  CHAT_PROVIDERS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RERANKER_MODEL,
  FAST_MODEL,
  INCLUDED_DECISION_MODEL,
  QUALITY_MODEL,
  RETIRED_EMBEDDING_MODEL,
  RETIRED_FAST_VISION_DECISION_MODEL,
  RETIRED_INCLUDED_DECISION_MODEL,
  TYPESAFE_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { projectAiModelPricing } from "@cubby/schemas/values/ai/pricing";
import { describe, expect, it } from "vite-plus/test";

import { buildAiModelPricingOut } from "./model-pricing";

describe("ai.modelPricing", () => {
  it("validates strict empty input and output schema", () => {
    expect(aiModelPricingInput.safeParse({}).success).toBe(true);
    expect(aiModelPricingInput.safeParse({ extra: true }).success).toBe(false);
  });

  it("includes every active declared model with telemetry ids and excludes retired models", () => {
    const pricing = projectAiModelPricing({});
    pricing[TYPESAFE_DECISION_MODEL].cost = {
      input: 0.042,
      output: 0,
      cache_read: 0,
    };
    pricing[VISION_DECISION_MODEL].cost = { input: 0.24, output: 0 };

    const result = aiModelPricingOut.parse(buildAiModelPricingOut(pricing));
    expect(result.catalogAvailable).toBe(true);

    const activeIds = Object.entries(AI_MODELS)
      .filter(([, entry]) => entry.role !== "retired")
      .map(([id]) => id);
    expect(result.items.map((item) => item.model)).toEqual(activeIds);
    expect(
      result.items.some((item) => item.model === RETIRED_EMBEDDING_MODEL),
    ).toBe(false);

    const byModel = new Map(result.items.map((item) => [item.model, item]));
    expect(byModel.get(CHAT_CLASSIFIER_MODEL)).toMatchObject({
      model: CHAT_CLASSIFIER_MODEL,
      provider: "openai",
      role: "decision",
      inputPerMillion: 0.1,
      outputPerMillion: 0,
      pricingSource: "pi_sdk",
      vision: true,
    });
    expect(byModel.get(FAST_MODEL)).toMatchObject({
      model: FAST_MODEL,
      provider: "openai",
      role: "chat",
      inputPerMillion: 0.1,
      outputPerMillion: 0.5,
      pricingSource: "pi_sdk",
      chatTiers: ["fast"],
    });
    expect(
      byModel.get(CHAT_PROVIDERS.anthropic.models.standard)?.chatTiers,
    ).toEqual(["standard", "quality"]);
    expect(byModel.get(TYPESAFE_DECISION_MODEL)).toMatchObject({
      provider: "typesafe",
      role: "decision",
      inputPerMillion: 0.042,
      outputPerMillion: 0,
      pricingSource: "models.dev",
    });
    expect(byModel.get(RETIRED_FAST_VISION_DECISION_MODEL)).toMatchObject({
      provider: "cloudflare",
      role: "decision",
      inputPerMillion: 0.038,
      outputPerMillion: 0,
      pricingSource: "provider_list",
      neuronsPerMillionInputTokens: 3_455,
    });
    expect(byModel.get(RETIRED_INCLUDED_DECISION_MODEL)).toMatchObject({
      provider: "google-ai-studio",
      role: "decision",
      inputPerMillion: 0.1,
      outputPerMillion: 0,
      pricingSource: "provider_list",
    });
    expect(byModel.get(DEFAULT_EMBEDDING_MODEL)).toMatchObject({
      provider: "cloudflare",
      role: "embedding",
      inputPerMillion: 0.001694,
      outputPerMillion: 0,
      pricingSource: "provider_list",
      neuronsPerMillionInputTokens: 154,
    });
    expect(byModel.get(DEFAULT_RERANKER_MODEL)).toMatchObject({
      provider: "cloudflare",
      role: "reranker",
      inputPerMillion: 0.003113,
      outputPerMillion: 0,
      pricingSource: "provider_list",
      neuronsPerMillionInputTokens: 283,
    });
  });

  it("keeps pi_sdk models priced during a models.dev outage and leaves catalog models null", () => {
    const result = aiModelPricingOut.parse(buildAiModelPricingOut(null));
    expect(result.catalogAvailable).toBe(false);

    const byModel = new Map(result.items.map((item) => [item.model, item]));
    expect(byModel.get(QUALITY_MODEL)?.pricingSource).toBe("pi_sdk");
    expect(byModel.get(QUALITY_MODEL)?.tiers[0]).toMatchObject({
      inputTokensAbove: 272_000,
    });
    expect(byModel.get(TYPESAFE_DECISION_MODEL)).toMatchObject({
      inputPerMillion: null,
      outputPerMillion: null,
      pricingSource: null,
    });
    expect(byModel.get(RETIRED_FAST_VISION_DECISION_MODEL)).toMatchObject({
      inputPerMillion: null,
      outputPerMillion: null,
      pricingSource: null,
    });
  });

  it("sanitizes invalid or negative rates to null rather than zero", () => {
    const pricing = projectAiModelPricing({});
    pricing[TYPESAFE_DECISION_MODEL].cost = { input: Number.NaN, output: -1 };
    delete pricing[INCLUDED_DECISION_MODEL].fallback;
    pricing[INCLUDED_DECISION_MODEL].cost = {
      input: 0.5,
      output: 0,
      tiers: [
        {
          input: 1,
          output: 0,
          tier: { type: "context", size: 100_000 },
        },
        {
          input: -2,
          output: 0,
          tier: { type: "context", size: 200_000 },
        },
      ],
    };

    const result = buildAiModelPricingOut(pricing, () => null);
    const byModel = new Map(result.items.map((item) => [item.model, item]));
    expect(byModel.get(TYPESAFE_DECISION_MODEL)).toMatchObject({
      inputPerMillion: null,
      outputPerMillion: null,
      pricingSource: null,
    });
    expect(byModel.get(INCLUDED_DECISION_MODEL)).toMatchObject({
      inputPerMillion: 0.5,
      outputPerMillion: 0,
      pricingSource: "models.dev",
      tiers: [
        {
          inputTokensAbove: 100_000,
          inputPerMillion: 1,
          outputPerMillion: 0,
          cacheReadPerMillion: null,
          cacheWritePerMillion: null,
        },
      ],
    });
  });
});
