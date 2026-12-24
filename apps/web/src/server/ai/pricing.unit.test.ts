import { DatabaseSync } from "node:sqlite";

import type { SqlStorage } from "@cloudflare/workers-types";
import { DECISION_MODEL, QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import {
  AI_MODEL_PRICING_SET_HASH,
  createAiModelPricingSnapshot,
  estimateAiUsageCost,
  projectAiModelPricing,
  quoteAiDecisionRequest,
} from "@cubby/schemas/values/ai/pricing";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import { handleScheduledInvocation } from "~/server/worker/scheduled";

import {
  aiModelPricingEdgeCacheUrl,
  createServerAiModelPricing,
} from "./pricing";

type CatalogProviders = Parameters<typeof projectAiModelPricing>[0];
type CatalogProvider = CatalogProviders[string];
type CatalogModel = CatalogProvider["models"][string];
type CatalogCost = NonNullable<CatalogModel["cost"]>;
type CatalogLimit = CatalogModel["limit"];

function createTestSqlStorage(): SqlStorage {
  const db = new DatabaseSync(":memory:");
  return {
    exec<T extends Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ) {
      const stmt = db.prepare(query);
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith("SELECT")) {
        const rows = stmt.all(...(bindings as never[])) as T[];
        return rows[Symbol.iterator]();
      }
      stmt.run(...(bindings as never[]));
      return [][Symbol.iterator]();
    },
  } as unknown as SqlStorage;
}

function createMemoryEdgeCache() {
  const entries = new Map<
    string,
    { body: string; cacheControl: string | null }
  >();
  const match = vi.fn(async (request: RequestInfo | URL) => {
    const key = typeof request === "string" ? request : request.toString();
    const hit = entries.get(key);
    return hit
      ? new Response(hit.body, {
          headers: { "content-type": "application/json" },
        })
      : undefined;
  });
  const put = vi.fn(async (request: RequestInfo | URL, response: Response) => {
    const key = typeof request === "string" ? request : request.toString();
    entries.set(key, {
      body: await response.text(),
      cacheControl: response.headers.get("Cache-Control"),
    });
  });
  return {
    cache: { match, put } as unknown as Cache,
    entries,
    match,
    put,
  };
}

function syntheticCatalog(decisionInputRate = 0.042): CatalogProviders {
  const model = (
    id: string,
    cost: CatalogCost,
    limit: CatalogLimit = { context: 10_000, input: 9_000, output: 0 },
  ): CatalogModel => ({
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
    limit,
    cost,
  });
  const provider = (
    id: string,
    models: Record<string, CatalogModel>,
  ): CatalogProvider => ({
    id,
    env: [],
    npm: "",
    name: id,
    doc: "",
    models,
  });
  return {
    openai: provider("openai", {
      [QUALITY_MODEL]: model(
        QUALITY_MODEL,
        { input: 2, output: 10, cache_read: 0.2 },
        { context: 400_000, output: 128_000 },
      ),
    }),
    "cloudflare-ai-gateway": provider("cloudflare-ai-gateway", {
      [DECISION_MODEL]: model(
        DECISION_MODEL,
        { input: decisionInputRate, output: 0, cache_read: 0 },
        { context: 10_000, input: 9_000, output: 0 },
      ),
    }),
  };
}

afterEach(() => {
  setCfEnv(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("server AI model pricing out-of-band snapshots", () => {
  it("reads a projected snapshot from caches.default on cold start with zero DO RPC and zero models.dev fetches", async () => {
    const now = 1_700_000_000_000;
    const edge = createMemoryEdgeCache();
    const cronGate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const getSettingSpy = vi.spyOn(cronGate, "getSetting");
    const fetchMock = vi.fn(async () => Response.json(syntheticCatalog()));

    const seeded = createAiModelPricingSnapshot(
      projectAiModelPricing(syntheticCatalog(0.055)),
      { fetchedAt: now - 60_000 },
    );
    await edge.put(
      aiModelPricingEdgeCacheUrl(AI_MODEL_PRICING_SET_HASH),
      Response.json(seeded),
    );
    edge.put.mockClear();

    const isolate = createServerAiModelPricing({
      fetch: fetchMock,
      getEdgeCache: () => edge.cache,
      getCronGate: () => cronGate,
      now: () => now,
      scheduleBackground: (work) => work(),
    });

    const pricing = await isolate.current();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSettingSpy).not.toHaveBeenCalled();
    // Both cost and limit are preserved intact for paid admission quoting.
    expect(
      quoteAiDecisionRequest(pricing, {
        provider: "typesafe",
        model: DECISION_MODEL,
        questionCount: 2,
      }),
    ).toEqual({
      provider: "typesafe",
      model: DECISION_MODEL,
      inputTokens: 20_000,
      outputTokens: 0,
      maxCostUsd: 0.0011,
    });
    expect(
      estimateAiUsageCost(pricing, "openai", QUALITY_MODEL, {
        inputTokens: 1_000_000,
        outputTokens: 0,
      }),
    ).toBeCloseTo(2, 8);
  });

  it("reads from CronGateDO on edge cache miss, warms caches.default, and never fetches models.dev", async () => {
    const now = 1_700_000_000_000;
    const edge = createMemoryEdgeCache();
    const cronGate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const fetchMock = vi.fn(async () => Response.json(syntheticCatalog()));

    const seeded = createAiModelPricingSnapshot(
      projectAiModelPricing(syntheticCatalog(0.042)),
      { fetchedAt: now - 120_000 },
    );
    const serialized = JSON.stringify(seeded);
    expect(serialized.length).toBeLessThan(5_000);
    await cronGate.setSetting("aiModelPricingSnapshot", serialized, {
      nowMs: now - 120_000,
    });

    const isolate = createServerAiModelPricing({
      fetch: fetchMock,
      getEdgeCache: () => edge.cache,
      getCronGate: () => cronGate,
      now: () => now,
      scheduleBackground: (work) => work(),
    });

    const pricing = await isolate.current();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pricing?.[DECISION_MODEL]).toEqual({
      provider: "typesafe",
      cost: { input: 0.042, output: 0, cache_read: 0 },
      limit: { context: 10_000, input: 9_000, output: 0 },
    });
    expect(edge.put).toHaveBeenCalledOnce();
    expect(
      edge.entries.get(aiModelPricingEdgeCacheUrl(AI_MODEL_PRICING_SET_HASH))
        ?.cacheControl,
    ).toBe("max-age=3600");

    // A second cold isolate now hits caches.default without touching CronGateDO.
    const getSettingSpy = vi.spyOn(cronGate, "getSetting");
    const secondIsolate = createServerAiModelPricing({
      fetch: fetchMock,
      getEdgeCache: () => edge.cache,
      getCronGate: () => cronGate,
      now: () => now + 10_000,
      scheduleBackground: (work) => work(),
    });
    expect((await secondIsolate.current())?.[DECISION_MODEL]?.cost?.input).toBe(
      0.042,
    );
    expect(getSettingSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("invalidates stale snapshots when the declared modelSetHash changes and refreshes both layers", async () => {
    const now = 1_700_000_000_000;
    const edge = createMemoryEdgeCache();
    const cronGate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const staleHash = "0000000000000001";
    const nextHash = "0000000000000002";

    const staleSnapshot = createAiModelPricingSnapshot(
      projectAiModelPricing(syntheticCatalog(0.01)),
      { fetchedAt: now - 60_000, modelSetHash: staleHash },
    );
    await cronGate.setSetting(
      "aiModelPricingSnapshot",
      JSON.stringify(staleSnapshot),
      { nowMs: now - 60_000 },
    );
    await edge.put(
      aiModelPricingEdgeCacheUrl(staleHash),
      Response.json(staleSnapshot),
    );

    const fetchMock = vi.fn(async () => Response.json(syntheticCatalog(0.099)));
    const isolate = createServerAiModelPricing({
      fetch: fetchMock,
      getEdgeCache: () => edge.cache,
      getCronGate: () => cronGate,
      modelSetHash: nextHash,
      now: () => now,
      scheduleBackground: (work) => work(),
    });

    const pricing = await isolate.current();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(pricing?.[DECISION_MODEL]?.cost?.input).toBe(0.099);
    expect(pricing?.[DECISION_MODEL]?.limit).toEqual({
      context: 10_000,
      input: 9_000,
      output: 0,
    });
    expect(edge.entries.has(aiModelPricingEdgeCacheUrl(nextHash))).toBe(true);
    const persisted = await cronGate.getSetting("aiModelPricingSnapshot");
    expect(persisted).toContain(`"modelSetHash":"${nextHash}"`);
  });

  it("returns null with failure backoff when models.dev fails and no valid snapshot exists", async () => {
    let now = 1_700_000_000_000;
    const cronGate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const errors: Error[] = [];
    const fetchMock = vi.fn(
      async () => new Response("catalog down", { status: 503 }),
    );
    const isolate = createServerAiModelPricing({
      fetch: fetchMock,
      getEdgeCache: () => undefined,
      getCronGate: () => cronGate,
      failureBackoffMs: 300_000,
      now: () => now,
      onError: (error) => errors.push(error),
    });

    expect(await isolate.current()).toBeNull();
    expect(await isolate.current()).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(errors).toHaveLength(1);
    expect(await cronGate.getSetting("aiModelPricingSnapshot")).toBeNull();

    now += 300_001;
    expect(await isolate.current()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refreshes the stored snapshot on daytime hourly cron ticks so cold isolates skip models.dev", async () => {
    const daytime = new Date("2026-01-15T18:00:00Z");
    vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
    vi.useFakeTimers({ toFake: ["Date"], now: daytime });

    const cronGate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("models.dev")) {
        return Response.json(syntheticCatalog(0.077));
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const env = fromPartial<Env>({
      CF_VERSION_METADATA: { id: "synthetic" },
      CRON_GATE: {
        getByName: () => cronGate,
      },
      BACKGROUND_QUEUE: {
        send: async () => {},
        sendBatch: async () => {},
      },
    });

    await handleScheduledInvocation(
      { scheduledTime: +daytime, cron: CRON_SCHEDULES.mailCheck },
      env,
    );
    expect(fetchMock).toHaveBeenCalledOnce();

    // A duplicate tick 5 minutes later skips re-fetching models.dev.
    vi.setSystemTime(new Date(+daytime + 5 * 60_000));
    await handleScheduledInvocation(
      { scheduledTime: +daytime + 5 * 60_000, cron: CRON_SCHEDULES.mailCheck },
      env,
    );
    expect(fetchMock).toHaveBeenCalledOnce();

    // A brand-new cold isolate reads from CronGateDO with zero models.dev fetches.
    const coldIsolateFetch = vi.fn(async () => {
      throw new Error("cold isolate should not hit models.dev");
    });
    await withCfEnv(env, async () => {
      const coldIsolate = createServerAiModelPricing({
        fetch: coldIsolateFetch,
        getEdgeCache: () => undefined,
        now: () => +daytime + 5 * 60_000,
      });
      const pricing = await coldIsolate.current();
      expect(coldIsolateFetch).not.toHaveBeenCalled();
      expect(pricing?.[DECISION_MODEL]).toEqual({
        provider: "typesafe",
        cost: { input: 0.077, output: 0, cache_read: 0 },
        limit: { context: 10_000, input: 9_000, output: 0 },
      });
    });
  });
});
