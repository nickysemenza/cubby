import { runEntityId } from "@cubby/schemas/identifiers";
import {
  DECISION_MODEL,
  DEFAULT_EMBEDDING_MODEL,
  EXTRACTION_MODEL,
  FAST_MODEL,
  RETIRED_EMBEDDING_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { runWithExecutionCtx, setCfEnv } from "~/server/cf-env";
import { createDatabase } from "~/server/db/database-runtime";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";

import type { snapshotAiUsagePrice } from "./pricing";
import {
  type AiUsagePort,
  type RecordAiUsageInput,
  recordAiUsage,
  recordFeatureUsage,
} from "./usage";
const snapshot = vi.fn<typeof snapshotAiUsagePrice>();
beforeEach(() => snapshot.mockResolvedValue({ amount: null, evidence: null }));
afterEach(() => setCfEnv(undefined));

const runId = runEntityId.parse("00000000-0000-4000-8000-000000000001");

const db = createDatabase(() => {
  throw new Error("The injected telemetry port must not access the database");
});

describe("recordAiUsage", () => {
  // Regression: pricing and the queue send sat between an AI answer and its
  // response.
  it("does not hold a Worker response for its usage event", async () => {
    const emit = vi.fn<AiUsagePort["emit"]>(() => new Promise(() => {}));
    const deferred: Promise<unknown>[] = [];
    await runWithExecutionCtx(
      { waitUntil: (task) => deferred.push(task) },
      () =>
        recordAiUsage(
          db,
          {
            feature: "embeddings",
            provider: "openai",
            model: RETIRED_EMBEDDING_MODEL,
            operation: "embed",
            runId,
            durationMs: 1,
            transport: "cache",
          },
          { emit, snapshot },
        ),
    );
    expect(deferred).toHaveLength(1);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce());
  });

  it("preserves AI usage fields in the queued event", async () => {
    const emit = vi.fn<AiUsagePort["emit"]>();
    await recordAiUsage(
      db,
      {
        feature: "embeddings",
        provider: "openai",
        model: RETIRED_EMBEDDING_MODEL,
        operation: "embed",
        runId,
        jobKind: "purchase_import",
        jobId: "IMRUN-fixture",
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 31,
        cacheStatus: "none",
        applicationCacheStatus: "hit",
        transport: "cache",
        attempt: 0,
        chargedCost: 0,
        entity: {
          entityKind: "product",
          entityId: "9d4f70aa-5c8f-4f24-b7f8-d67d28111d86",
        },
      },
      { emit, snapshot },
    );

    expect(emit).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        type: "ai_usage",
        feature: "embeddings",
        runId,
        jobKind: "purchase_import",
        jobId: "IMRUN-fixture",
        inputTokens: 0,
        applicationCacheStatus: "hit",
        transport: "cache",
        attempt: 0,
        chargedCost: 0,
        outputTokens: 0,
        entityKind: "product",
        entityId: "9d4f70aa-5c8f-4f24-b7f8-d67d28111d86",
      }),
    );
  });

  // Accounting rules live in this writer so every caller — runner, crate
  // forwarder, audit recovery, agent coordinator — books the same way.
  async function emitted(input: Partial<RecordAiUsageInput>) {
    const emit = vi.fn<AiUsagePort["emit"]>();
    await recordAiUsage(
      db,
      {
        feature: "location-description",
        provider: "openai",
        model: FAST_MODEL,
        operation: "locationDescription",
        runId,
        durationMs: 3,
        transport: "gateway",
        ...input,
      },
      { emit, snapshot },
    );
    return emit.mock.calls[0]?.[1];
  }

  // Regression: AiAnalysis/recipe-flow replays omitted attempt and cost, so
  // the row defaulted to one attempt and was later priced from its tokens.
  it("books a caller-cache replay as zero attempts at no cost", async () => {
    expect(
      await emitted({
        transport: "cache",
        cacheStatus: "hit",
        inputTokens: 1_000,
      }),
    ).toMatchObject({
      transport: "cache",
      cacheStatus: "hit",
      attempt: 0,
      chargedCost: 0,
    });
  });

  it("books ChatGPT plan usage at no cost but keeps its model attempts", async () => {
    expect(
      await emitted({
        transport: "chatgpt",
        attempt: 2,
        inputTokens: 1_000,
        standardCost: 0.42,
        chargedCost: 0.42,
      }),
    ).toMatchObject({
      transport: "chatgpt",
      attempt: 2,
      standardCost: 0.42,
      chargedCost: 0,
    });
  });

  // A Gateway response-cache HIT still crossed the gateway and repeats the
  // provider's token figures; only its price is zero. The caller's own cache
  // state stays in `cacheStatus` untouched.
  it("books a gateway cache hit free without erasing its transport, tokens, or caller cache state", async () => {
    const event = await emitted({
      gatewayCacheStatus: "hit",
      gatewayLogId: "log-synthetic",
      cacheStatus: "miss",
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      standardCost: 0.003,
      chargedCost: 0.003,
    });
    expect(event).toMatchObject({
      transport: "gateway",
      gatewayLogId: "log-synthetic",
      standardCost: 0.003,
      cacheStatus: "miss",
      attempt: 1,
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      chargedCost: 0,
    });
    expect(event).not.toHaveProperty("gatewayCacheStatus");
  });

  it("keeps a gateway hit with zero token placeholders unpriced without equivalent inference evidence", async () => {
    const quote = {
      source: "estimate" as const,
      pricingSource: "models.dev" as const,
      pricingSnapshot: {
        provider: "openai",
        model: FAST_MODEL,
        capturedAt: "2026-01-01T00:00:00Z",
        rates: { input: 2, output: 0 },
      },
    };
    snapshot.mockResolvedValue({ amount: 0, evidence: quote });
    const placeholders = {
      gatewayCacheStatus: "hit" as const,
      inputTokens: 0,
      outputTokens: 0,
    };
    expect(await emitted(placeholders)).toMatchObject({
      standardCost: null,
      chargedCost: 0,
      costEvidence: { standard: null, billingReason: "cache" },
    });
    expect(
      await emitted({
        ...placeholders,
        standardCost: 0,
        chargedCost: 0,
        costEvidence: {
          standard: { ...quote, pricingSource: "pi_sdk" },
          charged: { source: "estimate" },
          billingReason: "standard",
        },
      }),
    ).toMatchObject({ standardCost: null, chargedCost: 0 });
    expect(
      await emitted({
        ...placeholders,
        standardCost: 0.003,
        costEvidence: {
          standard: quote,
          charged: null,
          billingReason: "cache",
        },
      }),
    ).toMatchObject({ standardCost: 0.003, chargedCost: 0 });
  });

  it("retains pi-ai usage.cost and snapshot without re-quoting models.dev, while quoting token-only calls", async () => {
    const canonical = {
      source: "estimate" as const,
      pricingSource: "models.dev" as const,
      pricingSnapshot: {
        provider: "openai",
        model: FAST_MODEL,
        capturedAt: "2026-01-01T00:00:00Z",
        rates: { input: 2, output: 0 },
      },
    };
    const sdk = {
      ...canonical,
      pricingSource: "pi_sdk" as const,
      pricingSnapshot: {
        ...canonical.pricingSnapshot,
        rates: { input: 3, output: 0 },
      },
    };
    snapshot.mockClear();
    snapshot.mockResolvedValue({ amount: 0.002, evidence: canonical });
    const usage = { inputTokens: 1000, outputTokens: 0 };
    const sdkCall = await emitted({
      ...usage,
      standardCost: 0.003,
      chargedCost: 0.003,
      costEvidence: { standard: sdk, charged: sdk, billingReason: "standard" },
    });
    expect(snapshot).not.toHaveBeenCalled();
    const tokenCall = await emitted(usage);
    expect(snapshot).toHaveBeenCalledOnce();
    expect(sdkCall).toMatchObject({
      standardCost: 0.003,
      chargedCost: 0.003,
      costEvidence: { standard: sdk, charged: sdk },
    });
    expect(tokenCall).toMatchObject({
      standardCost: 0.002,
      chargedCost: 0.002,
      costEvidence: { standard: canonical },
    });
  });

  it("labels a supplied comparison fallback when the canonical quote is unavailable", async () => {
    expect(
      await emitted({ standardCost: 0.003, chargedCost: 0.002 }),
    ).toMatchObject({
      standardCost: 0.003,
      chargedCost: 0.002,
      costEvidence: {
        standard: { source: "estimate", pricingSource: "caller" },
      },
    });
    expect(
      await emitted({
        transport: "cache",
        standardCost: 0.003,
        inputTokens: 1000,
      }),
    ).toMatchObject({ standardCost: null, chargedCost: 0 });
  });

  it("keeps a gateway miss's own cost", async () => {
    expect(
      await emitted({ gatewayCacheStatus: "miss", chargedCost: 0.003 }),
    ).toMatchObject({ chargedCost: 0.003 });
  });

  it("shares the 10,000 daily free neuron allowance across all Cloudflare Workers AI models", async () => {
    setCfEnv(fromPartial<Env>(gatewayEgressEnv()));

    // 1. Clef consumes 400k tokens -> 8,727.2 neurons (all within 10,000 free).
    const clef = await emitted({
      provider: "cloudflare",
      model: VISION_DECISION_MODEL,
      inputTokens: 400_000,
      outputTokens: 0,
    });
    expect(clef).toMatchObject({
      chargedCost: 0,
      costEvidence: { billingReason: "included" },
    });

    // 2. Clairic Flash consumes 200k tokens -> 1,818.2 neurons.
    //    Remaining free = 1,272.8 neurons; overage = 545.4 neurons * ($0.011 / 1,000).
    const clairicFlash = await emitted({
      provider: "cloudflare",
      model: EXTRACTION_MODEL,
      inputTokens: 200_000,
      outputTokens: 0,
    });
    expect(clairicFlash?.costEvidence).toMatchObject({
      billingReason: "overage",
    });
    expect(clairicFlash?.chargedCost).toBeCloseTo(545.4 * (0.011 / 1_000), 8);

    // 3. EmbeddingGemma-2 consumes 10k tokens -> 1.54 neurons (now fully overage).
    const embedding = await emitted({
      provider: "cloudflare",
      model: DEFAULT_EMBEDDING_MODEL,
      inputTokens: 10_000,
      outputTokens: 0,
    });
    expect(embedding?.costEvidence).toMatchObject({
      billingReason: "overage",
    });
    expect(embedding?.chargedCost).toBeCloseTo(1.54 * (0.011 / 1_000), 8);

    // 4. TypeSafe Jev (BYOK) never draws from the Cloudflare free neuron pool.
    snapshot.mockResolvedValueOnce({
      amount: 0.042,
      evidence: {
        source: "estimate",
        pricingSource: "models.dev",
        pricingSnapshot: {
          provider: "typesafe",
          model: DECISION_MODEL,
          capturedAt: "2026-12-05T00:00:00Z",
          rates: { input: 0.042, output: 0 },
        },
      },
    });
    const jev = await emitted({
      provider: "typesafe",
      model: DECISION_MODEL,
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    expect(jev).toMatchObject({
      chargedCost: 0.042,
      costEvidence: { billingReason: "standard" },
    });
  });

  it("drops local funding refusals before emitting usage rows", async () => {
    // `db` throws if accessed: proving a local refusal exits before any write.
    await expect(
      recordFeatureUsage(
        { feature: "location-description", model: FAST_MODEL },
        { db, runId, ownAsk: true, operation: "locationDescription" },
        {
          transport: "gateway",
          durationMs: 1,
          status: "failed",
          funding: "openai_credit",
          httpStatus: 400,
          refusal: {
            funding: "openai_credit",
            kind: "credit_exhausted",
            local: true,
            until: null,
          },
        },
      ),
    ).resolves.toBeUndefined();
  });
});
