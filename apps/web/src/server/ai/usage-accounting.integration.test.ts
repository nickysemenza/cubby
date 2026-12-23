import {
  providerFor,
  DECISION_MODEL,
  DEFAULT_EMBEDDING_MODEL,
  QUALITY_MODEL,
  RETIRED_EMBEDDING_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
/**
 * One model call records exactly one `AiUsage` row.
 *
 * Every accounting path used to call `recordAiUsage` itself; the rows only
 * stayed single because each call site happened to write one. These tests hold
 * the invariant at the boundary — a real database, the real gateway shim faked
 * only at the socket — so a second writer (a middleware plus a hand-written
 * record, say) shows up as a second row.
 */
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { AiBudgetExhaustedError } from "~/server/ai/budget";
import { gatewayEgressInput } from "~/server/ai/gateway-egress-contract";
import {
  ENTITY_EMBEDDING_FEATURE,
  LOCATION_DESCRIPTION_FEATURE,
  FIELD_SUGGESTION_FEATURE,
} from "~/server/ai/policy/features";
import {
  RESPOND_TOOL_NAME,
  runStructuredFeature,
  type StructuredRunPorts,
} from "~/server/ai/run-feature";
import {
  recordApplicationCacheHit,
  recordFeatureUsage,
} from "~/server/ai/usage";
import { getDb } from "~/server/db/helpers/core";
import { answer } from "~/server/db/schema";
import { aiUsage, run } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  gatewayEgressEnv,
  memoryWorkersAiClaims,
} from "~/server/testing/ai-gateway-egress";
import {
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";

// Accounting owns rows and cache charges; the Worker egress suite owns upstream auth.
async function stubDecisionEgress() {
  const { setCfEnv } = await import("~/server/cf-env");
  const fetchEgress = vi.fn(async (request: Request) => {
    const body = gatewayEgressInput.parse(await request.json());
    return globalThis.fetch("https://synthetic.invalid/ai/run", {
      method: "POST",
      headers: body.headers,
      signal: request.signal,
      body: JSON.stringify({
        model: body.endpoint.replace("run/", ""),
        input: body.query,
      }),
    });
  });
  const claimWorkersAiNeurons = memoryWorkersAiClaims();
  setCfEnv(
    fromPartial<Env>({
      AI_GATEWAY_EGRESS: {
        getByName: () =>
          fromPartial<ReturnType<Env["AI_GATEWAY_EGRESS"]["getByName"]>>({
            fetch: fetchEgress,
            claimWorkersAiNeurons,
          }),
      },
    }),
  );
  return fetchEgress;
}

// The SDK reads global fetch at request time. Route the catalog separately
// on every test, including when an inference socket is overridden.
const realFetch = vi.hoisted(() => {
  vi.resetModules();
  return globalThis.fetch;
});
function stubInferenceFetch(inference: typeof fetch) {
  const decisionCost = { input: 1, output: 2 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("models.dev")
      ? Response.json({
          openai: {
            models: {
              [QUALITY_MODEL]: { cost: decisionCost },
              [RETIRED_EMBEDDING_MODEL]: { cost: { input: 0.02, output: 0 } },
            },
          },
          "cloudflare-ai-gateway": {
            models: { [DECISION_MODEL]: { cost: decisionCost } },
          },
          "cloudflare-workers-ai": {
            models: {
              [VISION_DECISION_MODEL]: { cost: decisionCost },
              [DEFAULT_EMBEDDING_MODEL]: {
                cost: { input: 0.012, output: 0 },
              },
            },
          },
        })
      : inference(input, init),
  );
}
beforeEach(() => stubInferenceFetch(realFetch));

afterEach(async () => {
  (await import("~/server/cf-env")).setCfEnv(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("AiUsage accounting", () => {
  const ctx = withTestDb();

  async function usageRows() {
    return await getDb(ctx.db).select().from(aiUsage);
  }

  it.each([
    {
      model: DECISION_MODEL,
      provider: "typesafe",
      billingReason: "standard",
    },
    {
      model: VISION_DECISION_MODEL,
      provider: "cloudflare",
      billingReason: "included",
    },
  ])(
    "records exactly one usage row for the selected $model",
    async ({ model, provider, billingReason }) => {
      vi.stubEnv("AI_GATEWAY_API_KEY", "test-gateway-key");
      vi.resetModules();
      const egress = await stubDecisionEgress();
      stubInferenceFetch(async () => {
        const answer = {
          answers: {
            selection: {
              type: "choice",
              choice: "c0",
              confidence: 0.9,
              probabilities: { c0: 0.9, none: 0.1 },
            },
          },
          usage: { input_tokens: 100, output_tokens: 0 },
        };
        return Response.json(
          provider === "cloudflare" ? answer : { result: answer },
          { headers: { "cf-aig-log-id": "log-decision" } },
        );
      });
      const { runDecisionChoice } = await import("./decision-model");
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      await runDecisionChoice({
        feature: { ...FIELD_SUGGESTION_FEATURE, cache: false },
        subject: "synthetic decision",
        rules: "Choose one.",
        choices: ["one"],
        usage: { db: ctx.db, runId, operation: "decision-model-trial" },
        decisionModel: model,
      });
      expect(egress).toHaveBeenCalledOnce();
      const rows = await usageRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        model,
        provider,
        inputTokens: 100,
        outputTokens: 0,
        status: "succeeded",
        attempt: 1,
        gatewayLogId: "log-decision",
        cacheStatus: "none",
      });
      expect(rows[0]?.costEvidence).toMatchObject({ billingReason });
      // The Ask's Answer carries the charged cost of the usage its call wrote.
      const answers = await getDb(ctx.db)
        .select({ costMicros: answer.costMicros })
        .from(answer);
      expect(answers).toEqual([
        { costMicros: Math.round(Number(rows[0]!.chargedCost) * 1_000_000) },
      ]);
    },
  );

  // A Gateway response-cache HIT repeats the provider's usage but is not
  // billed; it still crossed the gateway, so it is no `cache` replay.
  it("books a decision the gateway served from its cache as a free gateway call", async () => {
    vi.stubEnv("AI_GATEWAY_API_KEY", "test-gateway-key");
    vi.resetModules();
    const egress = await stubDecisionEgress();
    stubInferenceFetch(async () =>
      Response.json(
        {
          result: {
            answers: {
              selection: {
                type: "choice",
                choice: "c0",
                confidence: 0.9,
                probabilities: { c0: 0.9, none: 0.1 },
              },
            },
            usage: { input_tokens: 100, output_tokens: 0 },
          },
        },
        {
          headers: {
            "cf-aig-log-id": "log-decision-hit",
            "cf-aig-cache-status": "HIT",
          },
        },
      ),
    );
    const { runDecisionChoice } = await import("./decision-model");
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    await runDecisionChoice({
      decisionModel: DECISION_MODEL,
      feature: { ...FIELD_SUGGESTION_FEATURE, cache: false },
      subject: "synthetic decision",
      rules: "Choose one.",
      choices: ["one"],
      usage: { db: ctx.db, runId, operation: "decision-model-trial" },
    });
    expect(egress).toHaveBeenCalledOnce();
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      transport: "gateway",
      gatewayLogId: "log-decision-hit",
      cacheStatus: "none",
      attempt: 1,
      inputTokens: 100,
      chargedCost: 0,
    });
  });

  it("records one row for one embeddings call", async () => {
    vi.resetModules();
    (await import("~/server/cf-env")).setCfEnv(
      fromPartial<Env>(gatewayEgressEnv()),
    );
    stubInferenceFetch(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            result: {
              data: [0, 1].map((index) => ({
                object: "embedding",
                index,
                embedding: Array.from({ length: 512 }, () => 0.5),
              })),
              usage: { prompt_tokens: 4, total_tokens: 4 },
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cf-aig-log-id": "log-embedding",
            },
          },
        ),
      ),
    );
    const { embedTexts } =
      await import("~/server/generic/embedding/service/semantic/embeddings");
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });

    await embedTexts(["eggs", "flour"], {
      db: ctx.db,
      runId,
      feature: ENTITY_EMBEDDING_FEATURE.feature,
      operation: "entityEmbeddingBackfill",
    });

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      feature: "entity-embedding",
      provider: "cloudflare",
      model: DEFAULT_EMBEDDING_MODEL,
      operation: "entityEmbeddingBackfill",
      runId,
      inputTokens: 4,
      cacheStatus: "none",
      gatewayLogId: "log-embedding",
      transport: "gateway",
      costEvidence: { billingReason: "included" },
    });
    expect(rows[0]?.standardCost).toBeGreaterThan(0);
    expect(rows[0]?.chargedCost).toBe(0);
  });

  it("records one row for one location vision model call", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    // The fake `callTarget` (pi-ai's own `fauxProvider()` test double — see
    // "Faux Provider for Tests") resolves `recordFeatureUsage` straight from
    // the `AssistantMessage` it hands back, the same as the real transport,
    // so the row count reflects every writer the runner attaches to a call:
    // a second one would show up as a second row.
    const faux = fauxProvider();
    const fauxModels = createModels();
    fauxModels.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(RESPOND_TOOL_NAME, {
          description: "Synthetic shelf of bins.",
          confidence: "high",
        }),
        { stopReason: "toolUse" },
      ),
    ]);
    const ports: StructuredRunPorts = {
      callTarget: (_model, call) => ({
        model: faux.getModel(),
        // SAFETY: the faux provider accepts any API's stream options as an
        // untyped bag; `options` carries provider-neutral chat settings,
        // shaped for the real model's API.
        complete: (context, options) => {
          call.onTransport?.("gateway");
          return fauxModels.complete(faux.getModel(), context, options);
        },
      }),
    };

    await runStructuredFeature(
      LOCATION_DESCRIPTION_FEATURE,
      { systemPrompts: ["frame"], messages: [{ role: "user", content: "x" }] },
      { db: ctx.db, runId, operation: "locationDescription" },
      ports,
    );

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      feature: "location-description",
      operation: "locationDescription",
      status: "succeeded",
      transport: "gateway",
    });
    // The faux provider estimates usage from message/response length rather
    // than taking an exact override; the invariant under test is "exactly
    // one row, populated from the real `AssistantMessage`", not these
    // particular counts.
    expect(rows[0]?.inputTokens).toBeGreaterThan(0);
    expect(rows[0]?.outputTokens).toBeGreaterThan(0);
  });

  it("records one row for a location analysis served from AiAnalysis", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Usage Accounting Shelf" }),
      ctx.actor,
    );
    const locationId = await resolveOrThrow(ctx.db, "location", shelf.id);

    // No model runs on an analysis-cache hit, so this is the only writer for
    // the call: the runner's usage middleware never fires.
    await recordFeatureUsage(
      LOCATION_DESCRIPTION_FEATURE,
      {
        db: ctx.db,
        runId,
        operation: "locationDescription",
        entity: { entityKind: "location", entityId: locationId },
      },
      { transport: "cache", durationMs: 0, cacheStatus: "hit" },
    );

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      feature: "location-description",
      provider: providerFor(LOCATION_DESCRIPTION_FEATURE.model),
      model: LOCATION_DESCRIPTION_FEATURE.model,
      operation: "locationDescription",
      runId,
      cacheStatus: "hit",
      entityKind: "location",
      entityId: locationId,
      transport: "cache",
      // Regression: replays defaulted to one attempt and an unset cost.
      attempt: 0,
      chargedCost: 0,
    });
  });

  // Regression: the chat runner dropped prompt-cache token classes and the
  // gateway's log id, and billed a gateway response-cache HIT in full.
  it.each(["hit", "miss"] as const)(
    "records a chat call's prompt-cache tokens and gateway %s verdict once",
    async (gatewayCacheStatus) => {
      // A catalog that cannot price this model must stay unknown; pi's own
      // estimate must not bypass the single accounting pricing source.
      stubInferenceFetch(async () => Response.json({}));
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const answer = fauxAssistantMessage(
        fauxToolCall(RESPOND_TOOL_NAME, {
          description: "Synthetic shelf of bins.",
          confidence: "high",
        }),
        { stopReason: "toolUse" },
      );
      const ports: StructuredRunPorts = {
        callTarget: (_model, call) => ({
          model: fauxProvider().getModel(),
          complete: async () => {
            call.onTransport?.("gateway");
            call.onResponse?.({
              gatewayLogId: "log-chat-hit",
              gatewayCacheStatus,
            });
            return {
              ...answer,
              usage: {
                input: 120,
                output: 30,
                cacheRead: 400,
                cacheWrite: 50,
                totalTokens: 600,
                cost: {
                  input: 0.1,
                  output: 0.1,
                  cacheRead: 0.1,
                  cacheWrite: 0.1,
                  total: 0.4,
                },
              },
            };
          },
        }),
      };

      await runStructuredFeature(
        LOCATION_DESCRIPTION_FEATURE,
        {
          systemPrompts: ["frame"],
          messages: [{ role: "user", content: "x" }],
        },
        { db: ctx.db, runId, operation: "locationDescription" },
        ports,
      );

      const rows = await usageRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        transport: "gateway",
        gatewayLogId: "log-chat-hit",
        cacheStatus: "none",
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 400,
        cacheWriteTokens: 50,
        chargedCost: gatewayCacheStatus === "hit" ? 0 : 0.4,
        standardCost: 0.4,
        costEvidence: {
          standard: { source: "estimate", pricingSource: "pi_sdk" },
          charged: { source: "estimate", pricingSource: "pi_sdk" },
          billingReason: gatewayCacheStatus === "hit" ? "cache" : "standard",
        },
      });
    },
  );

  it("records one zero-cost row for a decision served from the response cache", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });

    await recordApplicationCacheHit(
      FIELD_SUGGESTION_FEATURE,
      { db: ctx.db, runId, operation: "suggestFields.product.categoryId" },
      7,
      null,
    );

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      feature: "field-suggestion",
      provider: "typesafe",
      model: DECISION_MODEL,
      inputTokens: 0,
      outputTokens: 0,
      chargedCost: 0,
      attempt: 0,
      applicationCacheStatus: "hit",
      durationMs: 7,
      transport: "cache",
    });
  });

  // Savings from the response cache: the replay sends nothing, so its token
  // columns stay zero, but its standard comparison prices the inference the
  // cached answer originally consumed. A legacy entry stays unknown.
  it("prices a response-cache hit from the usage its entry retained", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const usageCtx = {
      db: ctx.db,
      runId,
      operation: "suggestFields.product.categoryId",
    };

    await recordApplicationCacheHit(FIELD_SUGGESTION_FEATURE, usageCtx, 7, {
      inputTokens: 100,
      outputTokens: 40,
    });
    await recordApplicationCacheHit(
      FIELD_SUGGESTION_FEATURE,
      usageCtx,
      7,
      null,
    );

    const rows = await usageRows();
    expect(rows).toHaveLength(2);
    const [priced, legacy] = [
      rows.find((row) => row.standardCost !== null),
      rows.find((row) => row.standardCost === null),
    ];
    expect(priced).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      chargedCost: 0,
      standardCost: (100 * 1 + 40 * 2) / 1_000_000,
      costEvidence: {
        billingReason: "cache",
        avoidedUsage: { inputTokens: 100, outputTokens: 40 },
        standard: { source: "estimate", pricingSource: "models.dev" },
      },
    });
    expect(legacy).toMatchObject({ chargedCost: 0, standardCost: null });
    expect(legacy?.costEvidence).not.toHaveProperty("avoidedUsage");
  });

  // A paid answer kept after a failed cache write is served by whichever Run
  // asks next, either by writing it first or under that Run's own claim.
  it.each([
    { branch: "publishes the kept answer", failedWrites: 3, claims: 1 },
    { branch: "reuses it under a new claim", failedWrites: 4, claims: 2 },
  ])(
    "books a hit to the consuming Run when it $branch",
    async ({ failedWrites, claims }) => {
      const payingRun = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const consumingRun = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_reclassify",
        trigger: "manual",
        status: "running",
      });
      let writes = 0;
      const publish = vi.fn(async () => {
        if (++writes <= failedWrites) throw new Error("synthetic outage");
        return true;
      });
      const readOrClaim = vi.fn(() => ({
        kind: "claimed" as const,
        token: "synthetic-lease",
      }));
      const cfEnv = await import("~/server/cf-env");
      vi.spyOn(cfEnv, "getAiResponseCacheNamespace").mockReturnValue(
        fromPartial<
          NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
        >({ getByName: () => fromPartial({ readOrClaim, publish }) }),
      );
      const { withAiResponseCache } =
        await import("~/server/ai/response-cache");
      const compute = vi.fn();
      const keyInput = {
        feature: "test",
        model: "test",
        promptVersion: crypto.randomUUID(),
      };
      const ask = (runId: typeof payingRun) =>
        withAiResponseCache({
          enabled: true,
          keyInput,
          validate: (value) => value,
          compute: async (_status, recordUsage) => {
            compute();
            recordUsage({ inputTokens: 100, outputTokens: 40 });
            return "synthetic answer";
          },
          onHit: (durationMs, avoided) =>
            recordApplicationCacheHit(
              FIELD_SUGGESTION_FEATURE,
              { db: ctx.db, runId, operation: "synthetic" },
              durationMs,
              avoided,
            ),
        });

      await expect(ask(payingRun)).rejects.toThrow(/was not written/);
      await expect(ask(consumingRun)).resolves.toBe("synthetic answer");

      expect(compute).toHaveBeenCalledOnce();
      expect(readOrClaim).toHaveBeenCalledTimes(claims);
      expect(await usageRows()).toEqual([
        expect.objectContaining({
          runId: consumingRun,
          applicationCacheStatus: "hit",
          chargedCost: 0,
          costEvidence: expect.objectContaining({
            avoidedUsage: expect.objectContaining({
              inputTokens: 100,
              outputTokens: 40,
            }),
          }),
        }),
      ]);
    },
  );

  // A connected ChatGPT plan owns the call once selected: a failure before any
  // HTTP response (the plan's RPC throwing) is still a ChatGPT call, never an
  // API call, and never silently retried through the gateway.
  it("records a failed ChatGPT call as chatgpt even without a response", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const faux = fauxProvider();
    const transports: string[] = [];
    const ports: StructuredRunPorts = {
      callTarget: (_model, call) => ({
        model: faux.getModel(),
        complete: async () => {
          call.onTransport?.("chatgpt");
          transports.push("chatgpt");
          throw new Error("ChatGPT inference exceeded its deadline");
        },
      }),
    };

    await expect(
      runStructuredFeature(
        LOCATION_DESCRIPTION_FEATURE,
        {
          systemPrompts: ["frame"],
          messages: [{ role: "user", content: "x" }],
        },
        { db: ctx.db, runId, operation: "locationDescription" },
        ports,
      ),
    ).rejects.toThrow(/deadline/);

    expect(transports).toEqual(["chatgpt"]);
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      feature: "location-description",
      status: "failed",
      transport: "chatgpt",
      inputTokens: null,
      outputTokens: null,
      chargedCost: 0,
    });
  });

  it.each([
    {
      label: "missing provider key",
      reason:
        "HTTP 400: Provider 'openai' has no BYOK credential named 'default'",
    },
    {
      label: "gateway balance refusal",
      reason:
        'OpenAI API error (403): {"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"}',
    },
  ])(
    "pauses the Run when the paid rung cannot be funded: $label",
    async ({ reason }) => {
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_reclassify",
        trigger: "manual",
        status: "running",
      });
      const faux = fauxProvider();
      const ports: StructuredRunPorts = {
        callTarget: () => ({
          model: faux.getModel(),
          complete: async () => {
            throw new Error(reason);
          },
        }),
      };

      await expect(
        runStructuredFeature(
          LOCATION_DESCRIPTION_FEATURE,
          {
            systemPrompts: ["frame"],
            messages: [{ role: "user", content: "x" }],
          },
          { db: ctx.db, runId, operation: "locationDescription" },
          ports,
        ),
      ).rejects.toBeInstanceOf(AiBudgetExhaustedError);

      const [paused] = await getDb(ctx.db)
        .select({
          status: run.status,
          failureCode: run.failureCode,
          dispatchError: run.dispatchError,
        })
        .from(run)
        .where(eq(run.id, runId));
      expect(paused).toMatchObject({
        status: "paused_auth",
        failureCode: "execution_limit",
        dispatchError: expect.stringContaining(reason),
      });
    },
  );

  it("skips usage when an exact subscription request is refused locally", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const { setCfEnv } = await import("~/server/cf-env");
    const gateway = vi.fn(async () => new Response("unexpected gateway call"));
    stubInferenceFetch(gateway);
    setCfEnv(fromPartial<Env>(gatewayEgressEnv()));

    await expect(
      runStructuredFeature(
        LOCATION_DESCRIPTION_FEATURE,
        {
          systemPrompts: ["frame"],
          messages: [{ role: "user", content: "x" }],
        },
        {
          db: ctx.db,
          runId,
          operation: "locationDescription",
          funding: "subscription",
        },
      ),
    ).rejects.toThrow(/subscription_unavailable/);

    expect(gateway).not.toHaveBeenCalled();
    expect(await usageRows()).toEqual([]);
  });

  // Plan refusals were invisible: the failed row kept no body, so a rejected
  // request shape could not be identified without a deploy.
  it("records a ChatGPT plan refusal's body on its failed row", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const faux = fauxProvider();
    const body = JSON.stringify({
      error: {
        type: "invalid_request_error",
        param: "input",
        code: "subscription_sharing_unsupported_capability",
        message: "Synthetic refusal",
      },
    });
    const ports: StructuredRunPorts = {
      callTarget: (_model, call) => ({
        model: faux.getModel(),
        complete: async () => {
          call.onTransport?.("chatgpt");
          call.onErrorResponse?.({
            status: 400,
            statusText: "Bad Request",
            body,
            retryAfter: null,
          });
          throw new Error("Synthetic provider error");
        },
      }),
    };

    await expect(
      runStructuredFeature(
        LOCATION_DESCRIPTION_FEATURE,
        {
          systemPrompts: ["frame"],
          messages: [{ role: "user", content: "x" }],
        },
        { db: ctx.db, runId, operation: "locationDescription" },
        ports,
      ),
    ).rejects.toThrow(/subscription_sharing_unsupported_capability/);

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", transport: "chatgpt" });
    expect(rows[0]?.failure).toContain("HTTP 400 Bad Request");
    expect(rows[0]?.failure).toContain(
      "subscription_sharing_unsupported_capability",
    );
  });

  // The model answered and was billed; only the forced tool call / schema
  // check failed. The row keeps the response's usage and cost.
  it("keeps a billed response's usage when its answer fails validation", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const faux = fauxProvider();
    const fauxModels = createModels();
    fauxModels.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(RESPOND_TOOL_NAME, { description: 42 }),
        { stopReason: "toolUse" },
      ),
    ]);
    const ports: StructuredRunPorts = {
      callTarget: (_model, call) => ({
        model: faux.getModel(),
        complete: (context, options) => {
          call.onTransport?.("gateway");
          return fauxModels.complete(faux.getModel(), context, options);
        },
      }),
    };

    await expect(
      runStructuredFeature(
        LOCATION_DESCRIPTION_FEATURE,
        {
          systemPrompts: ["frame"],
          messages: [{ role: "user", content: "x" }],
        },
        { db: ctx.db, runId, operation: "locationDescription" },
        ports,
      ),
    ).rejects.toThrow(/expected string/);

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", transport: "gateway" });
    expect(rows[0]?.inputTokens).toBeGreaterThan(0);
    expect(rows[0]?.outputTokens).toBeGreaterThan(0);
  });

  // Plan usage is never API spend, even when the registry could price the
  // tokens a ChatGPT response reports.
  it("never prices a ChatGPT plan call from its tokens", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const { recordAiUsage } = await import("~/server/ai/usage");
    await recordAiUsage(ctx.db, {
      provider: "openai",
      model: QUALITY_MODEL,
      feature: "location-description",
      operation: "locationDescription",
      runId,
      inputTokens: 1_000,
      outputTokens: 1_000,
      durationMs: 5,
      transport: "chatgpt",
    });

    const rows = await usageRows();
    expect(rows[0]).toMatchObject({ transport: "chatgpt", chargedCost: 0 });
  });

  // A message queued by the preceding deployment carries no cost; the
  // consumer prices it from tokens unless no model call was billed.
  it("records unknown when a failed call never selected a transport", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const faux = fauxProvider();
    const ports: StructuredRunPorts = {
      callTarget: () => ({
        model: faux.getModel(),
        complete: async () => {
          throw new Error("ChatGPT plan status lookup failed");
        },
      }),
    };

    await expect(
      runStructuredFeature(
        LOCATION_DESCRIPTION_FEATURE,
        {
          systemPrompts: ["frame"],
          messages: [{ role: "user", content: "x" }],
        },
        { db: ctx.db, runId, operation: "locationDescription" },
        ports,
      ),
    ).rejects.toThrow(/status lookup/);

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", transport: "unknown" });
  });
});
