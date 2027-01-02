import {
  CHAT_PROVIDERS,
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
  INCLUDED_DECISION_MODEL,
  QUALITY_MODEL,
  RETIRED_EMBEDDING_MODEL,
  RETIRED_FAST_VISION_DECISION_MODEL,
  RETIRED_INCLUDED_DECISION_MODEL,
  TYPESAFE_DECISION_MODEL as DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "./models";
import type {
  Model,
  ModelCost,
  Provider,
  ProviderMap,
} from "@opencode-ai/models";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  AI_MODEL_PRICING_SET_HASH,
  type AiModelPricingSnapshot,
  type AiModelPricingSnapshotStore,
  aiModelPricingSetHash,
  createAiModelPricing,
  createAiModelPricingSnapshot,
  estimateAiUsageCost,
  parseAiModelPricingSnapshot,
  projectAiModelPricing,
  priceAiUsage,
  quoteAiDecisionRequest as quote,
  quoteAiChatRequest,
} from "./pricing";

/** A synthetic models.dev `api.json`; rates are illustrative, not current. */
function catalog(): ProviderMap {
  const model = (id: string, cost: ModelCost): Model => ({
    id,
    name: id,
    description: "",
    attachment: false,
    reasoning: false,
    tool_call: false,
    release_date: "2026-01",
    last_updated: "2026-01",
    modalities: { input: ["text"], output: ["text"] },
    open_weights: false,
    limit: { context: 1_000_000, output: 100_000 },
    cost,
  });
  const provider = (
    id: string,
    costs: Record<string, ModelCost>,
  ): Provider => ({
    id,
    env: [],
    npm: "",
    name: id,
    doc: "",
    models: Object.fromEntries(
      Object.entries(costs).map(([modelId, cost]) => [
        modelId,
        model(modelId, cost),
      ]),
    ),
  });
  return {
    openai: provider("openai", {
      [QUALITY_MODEL]: {
        input: 2,
        output: 10,
        cache_read: 0.2,
        cache_write: 2.5,
        tiers: [
          {
            input: 4,
            output: 15,
            cache_read: 0.4,
            cache_write: 5,
            tier: { type: "context", size: 272_000 },
          },
        ],
      },
      [RETIRED_EMBEDDING_MODEL]: { input: 0.02, output: 0 },
      // A same-id row under the wrong provider must never be selected.
      [DECISION_MODEL]: { input: 99, output: 99 },
    }),
    "cloudflare-ai-gateway": provider("cloudflare-ai-gateway", {
      [DECISION_MODEL]: { input: 0.042, output: 0, cache_read: 0 },
    }),
    "cloudflare-workers-ai": provider("cloudflare-workers-ai", {
      [VISION_DECISION_MODEL]: { input: 0.24, output: 0 },
    }),
    anthropic: provider("anthropic", {
      [CHAT_PROVIDERS.anthropic.models.fast]: { input: 1, output: 5 },
    }),
  };
}

// Failure modes: a model priced under another provider's same-named row; a
// missing price booked as free; the stored vendor replaced by the catalog's
// provider id; cache tokens priced at zero when no cache rate exists.
describe("projectAiModelPricing", () => {
  const pricing = projectAiModelPricing(catalog());

  it("retains exact catalog token limits for a full-context decision reservation", () => {
    const providers = catalog();
    const decision = providers["cloudflare-ai-gateway"]?.models[DECISION_MODEL];
    if (!decision) throw new Error("Synthetic decision catalog row missing.");
    decision.limit = { context: 10_000, input: 9_000, output: 0 };
    expect(projectAiModelPricing(providers)[DECISION_MODEL]).toMatchObject({
      limit: { context: 10_000, input: 9_000, output: 0 },
    });
  });

  it("selects each model under its declared catalog provider, keeping the stored vendor", () => {
    expect(pricing[DECISION_MODEL]).toEqual({
      provider: "typesafe",
      cost: { input: 0.042, output: 0, cache_read: 0 },
      limit: { context: 1_000_000, output: 100_000 },
    });
    expect(
      quoteAiChatRequest(pricing, {
        provider: "anthropic",
        model: CHAT_PROVIDERS.anthropic.models.fast,
      })?.maxCostUsd,
    ).toBe(2.5);
    expect(pricing[VISION_DECISION_MODEL]?.provider).toBe("cloudflare");
  });

  it("leaves a model the catalog does not list unpriced, never free", () => {
    expect(pricing[CHAT_PROVIDERS.anthropic.models.standard]).toEqual({
      provider: "anthropic",
      cost: null,
      limit: null,
    });
    expect(
      estimateAiUsageCost(
        pricing,
        "anthropic",
        CHAT_PROVIDERS.anthropic.models.standard,
        {
          inputTokens: 1000,
        },
      ),
    ).toBeNull();
  });

  it("falls back to verified Workers AI rates for newly added Cloudflare slugs absent from models.dev", () => {
    expect(pricing[RETIRED_FAST_VISION_DECISION_MODEL]).toEqual({
      provider: "cloudflare",
      fallback: "provider_list",
      cost: { input: 0.038, output: 0 },
      limit: null,
    });
    expect(pricing[EXTRACTION_MODEL]).toEqual({
      provider: "cloudflare",
      fallback: "provider_list",
      cost: { input: 0.1, output: 0 },
      limit: null,
    });
    expect(pricing[EXTRACTION_ESCALATION_MODEL]).toEqual({
      provider: "cloudflare",
      fallback: "provider_list",
      cost: { input: 0.24, output: 0 },
      limit: null,
    });
    expect(
      estimateAiUsageCost(
        pricing,
        "cloudflare",
        RETIRED_FAST_VISION_DECISION_MODEL,
        {
          inputTokens: 1_000_000,
          outputTokens: 0,
        },
      ),
    ).toBeCloseTo(0.038, 8);
    expect(
      estimateAiUsageCost(pricing, "cloudflare", EXTRACTION_MODEL, {
        inputTokens: 1_000_000,
        outputTokens: 0,
      }),
    ).toBeCloseTo(0.1, 8);
    expect(
      estimateAiUsageCost(pricing, "cloudflare", EXTRACTION_ESCALATION_MODEL, {
        inputTokens: 1_000_000,
        outputTokens: 0,
      }),
    ).toBeCloseTo(0.24, 8);
  });

  it.each([RETIRED_INCLUDED_DECISION_MODEL, INCLUDED_DECISION_MODEL])(
    "records Google's input-only list price for %s without enabling paid admission",
    (model) => {
      const missing = projectAiModelPricing({});
      expect(
        priceAiUsage(missing, "google-ai-studio", model, {
          inputTokens: 1500,
          outputTokens: 0,
        }),
      ).toMatchObject({
        amount: 0.00015,
        evidence: {
          pricingSource: "provider_list",
          pricingSnapshot: { rates: { input: 0.1, output: 0 } },
        },
      });
      expect(
        quote(missing, {
          provider: "google-ai-studio",
          model,
          questionCount: 1,
        }),
      ).toBeNull();
      expect(
        priceAiUsage(missing, "openai", model, { inputTokens: 1500 }).amount,
      ).toBeNull();
    },
  );

  it("prefers live models.dev pricing over Workers AI fallbacks when present", () => {
    const providers = catalog();
    providers["cloudflare-workers-ai"]!.models[EXTRACTION_MODEL] = {
      ...providers["cloudflare-workers-ai"]!.models[VISION_DECISION_MODEL]!,
      id: EXTRACTION_MODEL,
      name: EXTRACTION_MODEL,
      cost: { input: 0.12, output: 0 },
    };
    const projected = projectAiModelPricing(providers);
    expect(projected[EXTRACTION_MODEL].fallback).toBeUndefined();
    expect(projected[EXTRACTION_MODEL]?.cost).toEqual({
      input: 0.12,
      output: 0,
    });
  });
});

// Reservations cannot use JSON bytes as billed tokens, underprice repeated
// questions/cache classes, or treat a missing catalog bound as a free call.
describe("quoteAiDecisionRequest", () => {
  function decisionCatalog() {
    const providers = catalog();
    const decision = providers["cloudflare-ai-gateway"]?.models[DECISION_MODEL];
    if (!decision) throw new Error("Synthetic decision catalog row missing.");
    decision.limit = { context: 10_000, input: 9_000, output: 0 };
    decision.cost = {
      input: 2,
      output: 0,
      cache_read: 6,
      tiers: [
        {
          input: 4,
          output: 0,
          cache_write: 7,
          tier: { type: "context", size: 8_000 },
        },
      ],
    };
    return { providers, decision };
  }
  const request = {
    provider: "typesafe",
    model: DECISION_MODEL,
    questionCount: 3,
  };

  it("bounds every question at full context and the highest applicable token rate, including explicit zero output", () => {
    const { providers } = decisionCatalog();
    expect(quote(projectAiModelPricing(providers), request)).toEqual({
      provider: "typesafe",
      model: DECISION_MODEL,
      inputTokens: 30_000,
      outputTokens: 0,
      maxCostUsd: 0.21,
    });
  });

  it("also reserves bounded output at the highest applicable completion or reasoning rate", () => {
    const { providers, decision } = decisionCatalog();
    decision.limit.output = 2_000;
    decision.cost = { input: 2, output: 4, reasoning: 9 };
    expect(
      quote(projectAiModelPricing(providers), { ...request, questionCount: 2 }),
    ).toEqual({
      provider: "typesafe",
      model: DECISION_MODEL,
      inputTokens: 20_000,
      outputTokens: 4_000,
      maxCostUsd: 0.076,
    });
  });

  it("refuses unsupported models, mismatched providers, missing catalog rows, and invalid question counts", () => {
    const { providers } = decisionCatalog();
    const pricing = projectAiModelPricing(providers);
    expect(quote(pricing, { ...request, model: QUALITY_MODEL })).toBeNull();
    expect(
      quote(pricing, { ...request, model: "unknown-decision" }),
    ).toBeNull();
    expect(quote(pricing, { ...request, provider: "cloudflare" })).toBeNull();
    expect(quote(null, request)).toBeNull();
    for (const questionCount of [0, -1, 1.5, Number.POSITIVE_INFINITY])
      expect(quote(pricing, { ...request, questionCount })).toBeNull();
  });

  it("refuses nonfinite/negative rates and absent or invalid finite token bounds", () => {
    const { providers, decision } = decisionCatalog();
    decision.limit.context = 0;
    expect(quote(projectAiModelPricing(providers), request)).toBeNull();
    decision.limit.context = 10_000;
    decision.limit.input = Number.POSITIVE_INFINITY;
    expect(quote(projectAiModelPricing(providers), request)).toBeNull();
    decision.limit.input = 9_000;
    decision.cost = { input: Number.NaN, output: 0 };
    expect(quote(projectAiModelPricing(providers), request)).toBeNull();
    decision.cost = { input: 2, output: 0, cache_write: -1 };
    expect(quote(projectAiModelPricing(providers), request)).toBeNull();
    delete decision.cost;
    expect(quote(projectAiModelPricing(providers), request)).toBeNull();
    delete providers["cloudflare-ai-gateway"]!.models[DECISION_MODEL];
    expect(quote(projectAiModelPricing(providers), request)).toBeNull();
  });
});

describe("quoteAiChatRequest", () => {
  it("quotes explicit context thresholds ahead of the legacy compatibility rate", () => {
    const providers = catalog();
    const model = providers.openai!.models[QUALITY_MODEL]!;
    model.limit = { context: 220_000, output: 32_000 };
    model.cost = {
      input: 2,
      output: 10,
      cache_write: 2.5,
      context_over_200k: { input: 4, output: 15, cache_write: 5 },
      tiers: [
        {
          input: 4,
          output: 15,
          cache_write: 5,
          tier: { type: "context", size: 272_000 },
        },
      ],
    };
    const quoteChat = () =>
      quoteAiChatRequest(projectAiModelPricing(providers), {
        provider: "openai",
        model: QUALITY_MODEL,
      });

    expect(quoteChat()?.maxCostUsd).toBe(0.87);
    model.limit.context = 300_000;
    expect(quoteChat()?.maxCostUsd).toBe(1.98);
    model.limit.context = 220_000;
    model.cost.tiers = [];
    expect(quoteChat()?.maxCostUsd).toBe(1.58);
  });
});

describe("estimateAiUsageCost", () => {
  const pricing = projectAiModelPricing(catalog());

  it("prices base and cache token classes", () => {
    expect(
      estimateAiUsageCost(pricing, "openai", QUALITY_MODEL, {
        inputTokens: 1000,
        outputTokens: 1000,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 10_000,
      }),
    ).toBeCloseTo(0.039, 8);
    expect(
      estimateAiUsageCost(pricing, "typesafe", DECISION_MODEL, {
        inputTokens: 1_000_000,
        outputTokens: 50,
      }),
    ).toBeCloseTo(0.042, 6);
    expect(
      estimateAiUsageCost(pricing, "openai", RETIRED_EMBEDDING_MODEL, {
        inputTokens: 45,
        outputTokens: null,
      }),
    ).toBeCloseTo(0.0000009, 10);
  });

  it("prices a prompt above a context tier at that tier's rates", () => {
    expect(
      estimateAiUsageCost(pricing, "openai", QUALITY_MODEL, {
        inputTokens: 200_000,
        cacheReadTokens: 100_000,
        outputTokens: 1000,
      }),
    ).toBeCloseTo(0.2 * 4 + 0.1 * 0.4 + 0.001 * 15, 8);
  });

  it("prices and captures the legacy rate above 200k total prompt tokens", () => {
    const providers = catalog();
    providers.openai!.models[QUALITY_MODEL]!.cost = {
      input: 1,
      output: 2,
      cache_read: 0.1,
      cache_write: 0.2,
      context_over_200k: {
        input: 3,
        output: 4,
        cache_read: 0.3,
        cache_write: 0.6,
      },
    };
    const pricing = projectAiModelPricing(providers);
    const usage = {
      inputTokens: 190_000,
      outputTokens: 1_000,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 5_000,
    };
    expect(
      estimateAiUsageCost(pricing, "openai", QUALITY_MODEL, usage),
    ).toBeCloseTo(0.1935, 10);

    usage.cacheWriteTokens = 5_001;
    const priced = priceAiUsage(pricing, "openai", QUALITY_MODEL, usage);
    expect(priced.amount).toBeCloseTo(0.5785006, 10);
    expect(estimateAiUsageCost(pricing, "openai", QUALITY_MODEL, usage)).toBe(
      priced.amount,
    );
    expect(priced.evidence?.pricingSnapshot.rates).toEqual({
      input: 3,
      output: 4,
      cache_read: 0.3,
      cache_write: 0.6,
    });
  });

  it("uses explicit thresholds when the catalog duplicates a rate in the legacy field", () => {
    const providers = catalog();
    providers.openai!.models[QUALITY_MODEL]!.cost = {
      input: 1,
      output: 0,
      context_over_200k: { input: 2, output: 0 },
      tiers: [
        { input: 3, output: 0, tier: { type: "context", size: 400_000 } },
        { input: 2, output: 0, tier: { type: "context", size: 272_000 } },
      ],
    };
    const pricing = projectAiModelPricing(providers);
    const pricedAt = (inputTokens: number) =>
      priceAiUsage(pricing, "openai", QUALITY_MODEL, { inputTokens });
    const underTier = pricedAt(220_000);
    expect(underTier.amount).toBe(0.22);
    expect(underTier.evidence?.pricingSnapshot.rates.input).toBe(1);
    expect(pricedAt(272_000).amount).toBe(0.272);
    expect(pricedAt(300_000).amount).toBe(0.6);
    expect(pricedAt(450_000).amount).toBe(1.35);
  });

  it("refuses cache tokens the catalog has no rate for", () => {
    expect(
      estimateAiUsageCost(
        pricing,
        "anthropic",
        CHAT_PROVIDERS.anthropic.models.fast,
        {
          inputTokens: 1000,
          cacheReadTokens: 1000,
        },
      ),
    ).toBeNull();
  });

  it("leaves unknown, mismatched, or tokenless rows unpriced", () => {
    expect(
      estimateAiUsageCost(pricing, "example", "unknown-model", {
        inputTokens: 1000,
      }),
    ).toBeNull();
    expect(
      estimateAiUsageCost(pricing, "typesafe", VISION_DECISION_MODEL, {
        inputTokens: 1000,
      }),
    ).toBeNull();
    expect(
      estimateAiUsageCost(pricing, "openai", QUALITY_MODEL, {
        inputTokens: null,
        outputTokens: undefined,
      }),
    ).toBeNull();
  });
});

// Failure modes: decision models silently dropped by the default catalog
// filter; a slow catalog stalling the usage writer; concurrent writers each
// downloading it; a failing catalog retried on every row.
describe("createAiModelPricing", () => {
  function deferred<T>() {
    let settle!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
      settle = resolve;
    });
    return { promise, resolve: settle };
  }

  function catalogFetch(response: () => Promise<Response>) {
    const urls: string[] = [];
    const fetch = vi.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return response();
    });
    return { fetch, urls };
  }

  it("requests every model type, including decision models", async () => {
    const { fetch, urls } = catalogFetch(async () => Response.json(catalog()));
    const pricing = createAiModelPricing({ fetch, onError: () => {} });
    expect((await pricing.current())?.[DECISION_MODEL]?.cost?.input).toBe(
      0.042,
    );
    expect(new URL(urls[0] ?? "").searchParams.get("type")).toBe("all");
  });

  it("shares one in-flight request and caches a success until its TTL", async () => {
    let now = 0;
    const { fetch } = catalogFetch(async () => Response.json(catalog()));
    const pricing = createAiModelPricing({
      fetch,
      now: () => now,
      ttlMs: 1000,
      onError: () => {},
    });
    await Promise.all([pricing.current(), pricing.current()]);
    await pricing.current();
    expect(fetch).toHaveBeenCalledOnce();
    now = 1001;
    await pricing.current();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shares a cold catalog load with a concurrent refresh and persists it once", async () => {
    const release = deferred<void>();
    const { fetch } = catalogFetch(async () => {
      await release.promise;
      return Response.json(catalog());
    });
    const write = vi.fn(async () => {});
    const pricing = createAiModelPricing({
      fetch,
      snapshotStore: { read: async () => null, write },
      onError: () => {},
    });

    const current = pricing.current();
    const refresh = pricing.refresh();
    release.resolve();
    const [loaded, refreshed] = await Promise.all([current, refresh]);
    expect(loaded?.[DECISION_MODEL]?.cost?.input).toBe(0.042);
    expect(refreshed).toBe(loaded);
    expect(await pricing.current()).toBe(loaded);
    expect(fetch).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
  });

  it("preserves a forced refresh when the concurrent cold load finds a snapshot", async () => {
    const stored = deferred<AiModelPricingSnapshot>();
    const fetched = deferred<Response>();
    const providers = catalog();
    const snapshot = createAiModelPricingSnapshot(
      projectAiModelPricing(providers),
    );
    providers["cloudflare-ai-gateway"]!.models[DECISION_MODEL]!.cost = {
      input: 0.084,
      output: 0,
    };
    const fetch = vi.fn(() => fetched.promise);
    const write = vi.fn(async () => {});
    const pricing = createAiModelPricing({
      fetch,
      snapshotStore: { read: () => stored.promise, write },
      onError: () => {},
    });
    const current = pricing.current();
    const refresh = pricing.refresh();
    // Give the refresh a turn while the old snapshot read is pending.
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    stored.resolve(snapshot);

    expect((await current)?.[DECISION_MODEL]?.cost?.input).toBe(0.042);
    expect((await pricing.current())?.[DECISION_MODEL]?.cost?.input).toBe(
      0.042,
    );
    fetched.resolve(Response.json(providers));
    expect((await refresh)?.[DECISION_MODEL]?.cost?.input).toBe(0.084);
    expect((await pricing.current())?.[DECISION_MODEL]?.cost?.input).toBe(
      0.084,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
  });

  it("retries a failed cold load for refresh and keeps the successful retry cached", async () => {
    const failed = deferred<Response>();
    const retry = deferred<Response>();
    const fetch = vi.fn(() => retry.promise);
    fetch.mockImplementationOnce(() => failed.promise);
    const onError = vi.fn();
    const pricing = createAiModelPricing({ fetch, onError });

    const current = pricing.current();
    // Let the cold load enter fetch before starting the refresh.
    await Promise.resolve();
    const refresh = pricing.refresh({ timeoutMs: 10_000 });
    failed.resolve(new Response("outage", { status: 503 }));
    expect(await current).toBeNull();
    const duringRetry = pricing.current();
    retry.resolve(Response.json(catalog()));
    const refreshed = await refresh;
    expect(refreshed?.[DECISION_MODEL]?.cost?.input).toBe(0.042);
    expect(await duringRetry).toBe(refreshed);
    expect(await pricing.current()).toBe(refreshed);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("reports a failure as unknown once, and backs off instead of retrying per row", async () => {
    let now = 0;
    const errors: Error[] = [];
    const { fetch } = catalogFetch(
      async () => new Response("synthetic outage", { status: 503 }),
    );
    const pricing = createAiModelPricing({
      fetch,
      now: () => now,
      failureBackoffMs: 500,
      onError: (error) => errors.push(error),
    });
    expect(await pricing.current()).toBeNull();
    expect(await pricing.current()).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(errors).toHaveLength(1);
    now = 501;
    await pricing.current();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("gives up on a catalog that does not answer within its timeout", async () => {
    const errors: Error[] = [];
    const fetch = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => {
            const reason: unknown = signal.reason;
            reject(
              reason instanceof Error
                ? reason
                : new Error("Pricing request aborted", { cause: reason }),
            );
          });
        }),
    );
    const pricing = createAiModelPricing({
      fetch,
      timeoutMs: 10,
      onError: (error) => errors.push(error),
    });
    expect(await pricing.current()).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("reads a valid projected snapshot on cold start without fetching models.dev", async () => {
    let now = 1_000_000;
    const seeded = createAiModelPricingSnapshot(
      projectAiModelPricing(catalog()),
      { fetchedAt: now - 60_000 },
    );
    const read = vi.fn(async () => seeded);
    const write = vi.fn(async () => {});
    const { fetch } = catalogFetch(async () => Response.json(catalog()));
    const pricing = createAiModelPricing({
      fetch,
      now: () => now,
      ttlMs: 1_000,
      snapshotMaxAgeMs: 100_000,
      snapshotStore: { read, write },
      onError: () => {},
    });

    const first = await pricing.current();
    expect(fetch).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(AI_MODEL_PRICING_SET_HASH);
    expect(first?.[DECISION_MODEL]).toEqual({
      provider: "typesafe",
      cost: { input: 0.042, output: 0, cache_read: 0 },
      limit: { context: 1_000_000, output: 100_000 },
    });

    // Warm isolate reuses memory without reading the store again.
    now += 500;
    await pricing.current();
    expect(read).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refreshes from models.dev when the stored snapshot hash mismatches or expires", async () => {
    let now = 1_000_000;
    let stored: AiModelPricingSnapshot | null = createAiModelPricingSnapshot(
      projectAiModelPricing(catalog()),
      { fetchedAt: now - 1_000, modelSetHash: "stale-hash" },
    );
    const store: AiModelPricingSnapshotStore = {
      read: vi.fn(async (hash) =>
        stored && stored.modelSetHash === hash ? stored : null,
      ),
      write: vi.fn(async (snapshot) => {
        stored = snapshot;
      }),
    };
    const { fetch } = catalogFetch(async () => Response.json(catalog()));
    const pricing = createAiModelPricing({
      fetch,
      now: () => now,
      ttlMs: 1_000,
      snapshotMaxAgeMs: 10_000,
      snapshotStore: store,
      onError: () => {},
    });

    const loaded = await pricing.current();
    expect(fetch).toHaveBeenCalledOnce();
    expect(store.write).toHaveBeenCalledOnce();
    expect(stored?.modelSetHash).toBe(AI_MODEL_PRICING_SET_HASH);
    expect(loaded?.[DECISION_MODEL]?.limit).toEqual({
      context: 1_000_000,
      output: 100_000,
    });

    // Advance past snapshotMaxAgeMs -> cold reload refetches and rewrites.
    now += 20_000;
    await pricing.current();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(store.write).toHaveBeenCalledTimes(2);
  });

  it("updates the stored snapshot on refresh() and keeps the prior snapshot on outage", async () => {
    let now = 1_000_000;
    const box: { stored: AiModelPricingSnapshot | null } = { stored: null };
    const store: AiModelPricingSnapshotStore = {
      read: vi.fn(async () => box.stored),
      write: vi.fn(async (snapshot) => {
        box.stored = snapshot;
      }),
    };
    let shouldFail = false;
    const errors: Error[] = [];
    const { fetch } = catalogFetch(async () =>
      shouldFail
        ? new Response("outage", { status: 503 })
        : Response.json(catalog()),
    );
    const pricing = createAiModelPricing({
      fetch,
      now: () => now,
      ttlMs: 60_000,
      snapshotStore: store,
      onError: (error) => errors.push(error),
    });

    expect((await pricing.refresh())?.[DECISION_MODEL]?.cost?.input).toBe(
      0.042,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(box.stored?.fetchedAt).toBe(now);

    // Within minAgeMs, refresh() reuses the stored snapshot without fetching.
    now += 10_000;
    await pricing.refresh({ minAgeMs: 30_000 });
    expect(fetch).toHaveBeenCalledOnce();

    // Past minAgeMs during an outage, refresh() returns null without clobbering stored data.
    now += 30_000;
    shouldFail = true;
    expect(await pricing.refresh({ minAgeMs: 30_000 })).toBeNull();
    expect(errors).toHaveLength(1);
    expect(box.stored?.fetchedAt).toBe(1_000_000);
    expect(store.write).toHaveBeenCalledOnce();
  });
});

describe("aiModelPricingSetHash & parseAiModelPricingSnapshot", () => {
  it("changes deterministically whenever declared models or projection inputs change", () => {
    const base = {
      "model-a": { provider: "openai", catalogProvider: "openai" },
    };
    const same = {
      "model-a": { provider: "openai", catalogProvider: "openai" },
    };
    const added = {
      ...base,
      "model-b": { provider: "anthropic", catalogProvider: "anthropic" },
    };
    const changedCatalogProvider = {
      "model-a": { provider: "openai", catalogProvider: "azure" },
    };
    const changedListCost = {
      "model-a": {
        provider: "openai",
        catalogProvider: "openai",
        listCost: { input: 0.1, output: 0 },
      },
    };

    expect(aiModelPricingSetHash(base)).toBe(aiModelPricingSetHash(same));
    expect(aiModelPricingSetHash(base)).not.toBe(aiModelPricingSetHash(added));
    expect(aiModelPricingSetHash(base)).not.toBe(
      aiModelPricingSetHash(changedCatalogProvider),
    );
    expect(aiModelPricingSetHash(base)).not.toBe(
      aiModelPricingSetHash(changedListCost),
    );
  });

  it("round-trips both cost and limit under 5 KB and rejects mismatched or expired snapshots", () => {
    const providers = catalog();
    providers["cloudflare-ai-gateway"]!.models[DECISION_MODEL]!.limit = {
      context: 10_000,
      input: 9_000,
      output: 0,
    };
    const snapshot = createAiModelPricingSnapshot(
      projectAiModelPricing(providers),
      { fetchedAt: 500_000 },
    );
    const json = JSON.stringify(snapshot);
    expect(json.length).toBeLessThan(5_000);

    const parsed = parseAiModelPricingSnapshot(json, {
      maxAgeMs: 60_000,
      now: 530_000,
    });
    expect(parsed?.pricing[DECISION_MODEL]).toEqual({
      provider: "typesafe",
      cost: { input: 0.042, output: 0, cache_read: 0 },
      limit: { context: 10_000, input: 9_000, output: 0 },
    });
    expect(parsed?.pricing[QUALITY_MODEL]?.cost?.tiers).toHaveLength(1);

    // Mismatched hash, expired age, invalid JSON, or missing declared model row all reject.
    expect(
      parseAiModelPricingSnapshot(json, { expectedModelSetHash: "wrong-hash" }),
    ).toBeNull();
    expect(
      parseAiModelPricingSnapshot(json, { maxAgeMs: 10_000, now: 530_000 }),
    ).toBeNull();
    // Future-dated fetchedAt must not bypass maxAgeMs expiration.
    expect(
      parseAiModelPricingSnapshot(json, { maxAgeMs: 60_000, now: 499_000 }),
    ).toBeNull();
    expect(parseAiModelPricingSnapshot("{not-json")).toBeNull();
    const missingRow = JSON.parse(json) as { pricing: Record<string, unknown> };
    delete missingRow.pricing[DECISION_MODEL];
    expect(parseAiModelPricingSnapshot(missingRow)).toBeNull();
  });
});

it("retains a token-class pricing snapshot independent of subsequent catalog edits", () => {
  const providers = catalog();
  const priced = priceAiUsage(
    projectAiModelPricing(providers),
    "openai",
    QUALITY_MODEL,
    { inputTokens: 300_000, outputTokens: 0 },
  );
  expect(priced.amount).toBe(1.2);
  expect(priced.evidence?.pricingSnapshot.rates.input).toBe(4);
  providers.openai!.models[QUALITY_MODEL]!.cost!.tiers![0]!.input = 99;
  expect(priced.evidence?.pricingSnapshot.rates.input).toBe(4);
  expect(priced.amount).toBe(1.2);
});
