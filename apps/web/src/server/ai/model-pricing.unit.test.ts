import { aiModelPricingInput, aiModelPricingOut } from "@cubby/schemas/ai";
import { AI_MODELS } from "@cubby/schemas/values/ai/models";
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
    pricing["typesafe/jev"].cost = { input: 0.042, output: 0, cache_read: 0 };
    pricing["@cf/cloudflare/clef-2"].cost = { input: 0.24, output: 0 };

    const result = aiModelPricingOut.parse(buildAiModelPricingOut(pricing));
    expect(result.catalogAvailable).toBe(true);

    const activeIds = Object.entries(AI_MODELS)
      .filter(([, entry]) => entry.role !== "retired")
      .map(([id]) => id);
    expect(result.items.map((item) => item.model)).toEqual(activeIds);
    expect(
      result.items.some((item) => item.model === "text-embedding-3-small"),
    ).toBe(false);

    const byModel = new Map(result.items.map((item) => [item.model, item]));
    expect(byModel.get("classifier:gpt-6-luna")).toMatchObject({
      model: "classifier:gpt-6-luna",
      provider: "openai",
      role: "decision",
      inputPerMillion: 0.1,
      outputPerMillion: 0,
      pricingSource: "pi_sdk",
      vision: true,
    });
    expect(byModel.get("gpt-6-luna")).toMatchObject({
      model: "gpt-6-luna",
      provider: "openai",
      role: "chat",
      inputPerMillion: 0.1,
      outputPerMillion: 0.5,
      pricingSource: "pi_sdk",
      chatTiers: ["fast"],
    });
    expect(byModel.get("claude-sonnet-5-6")?.chatTiers).toEqual([
      "standard",
      "quality",
    ]);
    expect(byModel.get("typesafe/jev")).toMatchObject({
      provider: "typesafe",
      role: "decision",
      inputPerMillion: 0.042,
      outputPerMillion: 0,
      pricingSource: "models.dev",
    });
    expect(byModel.get("@cf/cloudflare/clef-flash")).toMatchObject({
      provider: "cloudflare",
      role: "decision",
      inputPerMillion: 0.038,
      outputPerMillion: 0,
      pricingSource: "provider_list",
      neuronsPerMillionInputTokens: 3_455,
    });
    expect(byModel.get("gemini-decision-1")).toMatchObject({
      provider: "google-ai-studio",
      role: "decision",
      inputPerMillion: 0.1,
      outputPerMillion: 0,
      pricingSource: "provider_list",
    });
  });

  it("keeps pi_sdk models priced during a models.dev outage and leaves catalog models null", () => {
    const result = aiModelPricingOut.parse(buildAiModelPricingOut(null));
    expect(result.catalogAvailable).toBe(false);

    const byModel = new Map(result.items.map((item) => [item.model, item]));
    expect(byModel.get("gpt-6.1-sol")?.pricingSource).toBe("pi_sdk");
    expect(byModel.get("gpt-6.1-sol")?.tiers[0]).toMatchObject({
      inputTokensAbove: 272_000,
    });
    expect(byModel.get("typesafe/jev")).toMatchObject({
      inputPerMillion: null,
      outputPerMillion: null,
      pricingSource: null,
    });
    expect(byModel.get("@cf/cloudflare/clef-flash")).toMatchObject({
      inputPerMillion: null,
      outputPerMillion: null,
      pricingSource: null,
    });
  });

  it("sanitizes invalid or negative rates to null rather than zero", () => {
    const pricing = projectAiModelPricing({});
    pricing["typesafe/jev"].cost = { input: Number.NaN, output: -1 };
    delete pricing["gemini-decision-2"].fallback;
    pricing["gemini-decision-2"].cost = {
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
    expect(byModel.get("typesafe/jev")).toMatchObject({
      inputPerMillion: null,
      outputPerMillion: null,
      pricingSource: null,
    });
    expect(byModel.get("gemini-decision-2")).toMatchObject({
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
