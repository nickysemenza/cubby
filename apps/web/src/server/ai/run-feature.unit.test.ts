import { readFileSync } from "node:fs";

import { runEntityId } from "@cubby/schemas/identifiers";
import {
  DEFAULT_EMBEDDING_MODEL,
  FAST_MODEL,
  getChatModelConfig,
  CHAT_PROVIDERS,
} from "@cubby/schemas/values/ai/models";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Context,
  type JsonObject,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import * as imageIntegrity from "~/domains/image/server/repo/image-integrity";
import { findErrorCause } from "~/lib/error-diagnostics";
import * as fundingWait from "~/server/ai/funding-wait";
import type { GatewayCallOptions } from "~/server/ai/gateway";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { creditRefusedResponse } from "~/server/ai/gateway-request";
import { cubbyPiProviders } from "~/server/ai/pi-providers";
import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import * as usageModule from "~/server/ai/usage";
import * as cfEnv from "~/server/cf-env";
import { createDatabase } from "~/server/db/database-runtime";
import {
  WorkDeferredError,
  withWorkContext,
} from "~/server/errors/work-errors";
import * as externalFetch from "~/server/external-fetch";

import { structuredModelInput } from "./model-ask-spec";
import { retainModelMedia, withResolvedImage } from "./model-media";
import {
  RECIPE_FLOW_PRIMARY_FEATURE,
  LOCATION_DESCRIPTION_FEATURE,
  PRODUCT_IDENTIFICATION_FEATURE,
  RUN_SUMMARY_FEATURE,
} from "./policy/features";
import { aiResponseCacheKey } from "./response-cache";
import {
  RESPOND_TOOL_NAME,
  identifyMedia,
  planStructuredRun,
  runEmbeddingFeature,
  runStructuredFeature,
  structuredCacheKeyInput,
  type StructuredRunPorts,
} from "./run-feature";
import type { AiRunContext } from "./usage";

const db = createDatabase(() => {
  throw new Error("run-feature unit tests never resolve a database runtime");
});
const runId = runEntityId.parse("00000000-0000-4000-8000-000000000001");

const syntheticPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOtQAAAAASUVORK5CYII=",
  "base64",
);

const request: AiChatRequest = {
  systemPrompts: ["frame"],
  messages: [{ role: "user", content: "subject" }],
};

/** A valid instance of the feature's schema, so `placeStructuredCall`'s
 * unconditional `spec.schema.parse()` never rejects a fixture — only the
 * fields a given test actually varies carry meaning. */
const PRODUCT_IDENTIFICATION_FIXTURE = {
  name: "n",
  manufacturer: "m",
  model: null,
  packageForm: null,
  size: null,
  attributes: [],
  confidence: "high",
  reasoning: "r",
};

/** A forced `respond` tool call carrying `args`, built the same way pi-ai's
 * own test provider expects (see "Faux Provider for Tests") rather than a
 * hand-rolled `AssistantMessage` literal. */
function respondWith(args: JsonObject): AssistantMessage {
  return fauxAssistantMessage(fauxToolCall(RESPOND_TOOL_NAME, args), {
    stopReason: "toolUse",
  });
}

interface CapturedCall {
  model: string;
  call: GatewayCallOptions;
  context: Context;
  options: unknown;
}

/**
 * Fakes `callTarget` on pi-ai's own faux provider (`@earendil-works/pi-ai`'s
 * `fauxProvider()`): a real `Model`, routed through a real `Models`
 * collection, answering with scripted `AssistantMessage`s consumed in queue
 * order — a repair test hands back a rejected answer on the first call and
 * a corrected one on the second. `complete` still captures each call's
 * context/options so the tier-mapping assertions below can inspect them.
 */
function fakePorts(responses: readonly AssistantMessage[]) {
  const calls: CapturedCall[] = [];
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([...responses]);
  const ports: StructuredRunPorts = {
    callTarget: (model, call) => ({
      model: faux.getModel(),
      complete: async (context, options) => {
        calls.push({ model, call, context, options });
        return models.complete(faux.getModel(), context, options);
      },
    }),
  };
  return { calls, ports };
}

// Stored provenance names the model that answered, which the funding ladder
// may choose over the feature's declared model.
it("reports the answering model to the caller", async () => {
  const { ports } = fakePorts([respondWith(PRODUCT_IDENTIFICATION_FIXTURE)]);
  const answering: StructuredRunPorts = {
    callTarget: (model, call, policy, onRefusedAttempt) => {
      const target = ports.callTarget(model, call, policy, onRefusedAttempt);
      return {
        ...target,
        complete: async (context, options) => ({
          ...(await target.complete(context, options)),
          model: CHAT_PROVIDERS.anthropic.models.standard,
        }),
      };
    },
  };
  const answered: string[] = [];
  const raw: string[] = [];
  await runStructuredFeature(
    PRODUCT_IDENTIFICATION_FEATURE,
    { systemPrompts: ["frame"], messages: [] },
    {
      runId,
      operation: "suggestCategory",
      onAnswered: (model) => answered.push(model),
      onProduced: (details) => raw.push(details.raw),
    },
    answering,
  );
  expect(answered).toEqual([CHAT_PROVIDERS.anthropic.models.standard]);
  expect(raw).toHaveLength(1);
  expect(JSON.parse(raw[0]!)).toMatchObject({
    model: CHAT_PROVIDERS.anthropic.models.standard,
  });
});

// Regression: answers stored under one output schema replayed indefinitely
// after the schema changed without a prompt version bump.
it("keys a structured answer by its output schema", async () => {
  const key = (schema: z.ZodType) =>
    aiResponseCacheKey(
      structuredCacheKeyInput(
        { ...LOCATION_DESCRIPTION_FEATURE, schema },
        request,
      ),
    );
  const original = z.object({ description: z.string() });
  expect(await key(original)).toBe(
    await key(z.object({ description: z.string() })),
  );
  expect(await key(original)).not.toBe(
    await key(
      z.object({
        description: z.string(),
        tags: z.array(z.string()).optional(),
      }),
    ),
  );
});

// Regression: an external image changed behind the same URL replayed the
// answer to its old bytes. Bucket originals can select retained JPEGs, so their
// application cache identity also follows the admitted bytes.
it("keys external and bucket media by their admitted bytes", async () => {
  const bodies = [
    syntheticPng,
    syntheticPng,
    Buffer.concat([syntheticPng, Buffer.from("one")]),
    Buffer.concat([syntheticPng, Buffer.from("two")]),
  ];
  const fetch = vi
    .spyOn(externalFetch, "fetchExternalResponse")
    .mockImplementation(
      async () =>
        new Response(bodies.shift(), {
          headers: { "content-type": "image/png" },
        }),
    );
  const key = async (url: string) =>
    aiResponseCacheKey(
      structuredCacheKeyInput(
        LOCATION_DESCRIPTION_FEATURE,
        (
          await identifyMedia({
            systemPrompts: ["frame"],
            messages: [
              {
                role: "user",
                content: [
                  { type: "image", source: { type: "url", value: url } },
                ],
              },
            ],
          })
        ).keyed,
      ),
    );
  try {
    const bucket = "http://localhost:9000/synthetic/images/shelf.jpg";
    expect(await key(bucket)).toBe(await key(bucket));
    expect(fetch).toHaveBeenCalledTimes(2);
    const external = "https://example.com/shelf.jpg";
    expect(await key(external)).not.toBe(await key(external));
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    fetch.mockRestore();
  }
});

// Regression: one stored call fetched its photo once but decoded, inspected and
// hashed the same bytes again for its Answer key and for every tier it asked.
it("reads and checks each image once across its hashes and tiers", async () => {
  const fetch = vi
    .spyOn(externalFetch, "fetchExternalResponse")
    .mockImplementation(async () => new Response(syntheticPng));
  const inspect = vi.spyOn(imageIntegrity, "inspectImageFile");
  const { calls, ports } = fakePorts([
    respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "bad" }),
    respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "good" }),
  ]);
  try {
    const { sent } = await identifyMedia({
      systemPrompts: ["frame"],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "url", value: "https://example.com/shelf.png" },
            },
          ],
        },
      ],
    });
    const input = structuredModelInput(PRODUCT_IDENTIFICATION_FEATURE, sent);
    // The stored Answer's key is the one unread inline bytes give.
    expect(await retainModelMedia(input)).toEqual(
      await retainModelMedia(structuredClone(input)),
    );
    await runStructuredFeature(
      PRODUCT_IDENTIFICATION_FEATURE,
      sent,
      {
        runId,
        operation: "synthetic.media",
        validate: ({ reasoning }) =>
          reasoning === "good" ? { ok: true } : { ok: false, issues: ["bad"] },
      },
      ports,
    );
    expect(calls).toHaveLength(2);
    expect(fetch).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledOnce();
  } finally {
    fetch.mockRestore();
    inspect.mockRestore();
  }
});

it("keys an image its caller already read as the same bytes downloaded, without a fetch", async () => {
  const fetch = vi
    .spyOn(externalFetch, "fetchExternalResponse")
    .mockImplementation(async () => new Response(syntheticPng));
  const inspect = vi.spyOn(imageIntegrity, "inspectImageFile");
  const imageRequest = (): AiChatRequest => ({
    systemPrompts: ["frame"],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "url", value: "https://example.com/shelf.png" },
          },
        ],
      },
    ],
  });
  try {
    const downloaded = await identifyMedia(imageRequest());
    fetch.mockClear();
    inspect.mockClear();
    const resolved = withResolvedImage(imageRequest(), {
      content: {
        type: "image",
        data: syntheticPng.toString("base64"),
        mimeType: "image/png",
      },
      sha256: "unused-by-the-cache-key",
    });
    // The request still names its stored URL.
    expect(resolved).toEqual(imageRequest());
    expect(await identifyMedia(resolved)).toEqual(downloaded);
    expect(fetch).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(() => withResolvedImage(request, fromPartial({}))).toThrow(
      "exactly one image",
    );
  } finally {
    fetch.mockRestore();
    inspect.mockRestore();
  }
});

// Regression: a Job page deferred on one busy key while a sibling miss's paid
// provider call was still running, so the Worker could end before that
// vector was stored.
it("stores a sibling's paid embedding before deferring on a busy key", async () => {
  const embeddingKey = (text: string) =>
    aiResponseCacheKey({
      feature: "embedding",
      model: DEFAULT_EMBEDDING_MODEL,
      promptVersion: "1",
      embedding: { text, dimensions: 2 },
    });
  const busyKey = await embeddingKey("synthetic busy text");
  const missKey = await embeddingKey("synthetic missing text");
  const published: string[] = [];
  const store = {
    readOrClaimMany: (requests: readonly { key: string }[]) =>
      requests.map(({ key }) =>
        key === busyKey
          ? { kind: "busy" as const }
          : { kind: "claimed" as const, token: `token-${key}` },
      ),
    renew: () => true,
    publish: (key: string) => {
      published.push(key);
      return true;
    },
    release: () => undefined,
  };
  const namespace = vi
    .spyOn(cfEnv, "getAiResponseCacheNamespace")
    .mockReturnValue(fromPartial({ getByName: () => fromPartial(store) }));
  try {
    await expect(
      withWorkContext(() =>
        runEmbeddingFeature(
          { feature: "embedding", model: DEFAULT_EMBEDDING_MODEL },
          {
            texts: ["synthetic busy text", "synthetic missing text"],
            dimensions: 2,
            cache: true,
            embed: async (texts) => {
              await new Promise((resolve) => setTimeout(resolve, 20));
              return {
                embeddings: texts.map((_, index) => ({
                  index,
                  vector: [index, 1],
                })),
              };
            },
          },
          { operation: "embed" },
        ),
      ),
    ).rejects.toBeInstanceOf(WorkDeferredError);
    expect(published).toEqual([missKey]);
  } finally {
    namespace.mockRestore();
  }
});

it("keeps the model, gateway route, operation, and provider cause on a failed call", async () => {
  const providerError = Object.assign(new Error("Wholesale Rate limited"), {
    status: 429,
    code: 2018,
  });
  const faux = fauxProvider();
  const ports: StructuredRunPorts = {
    callTarget: () => ({
      model: faux.getModel(),
      complete: async () => {
        throw providerError;
      },
    }),
  };
  await expect(
    runStructuredFeature(
      RECIPE_FLOW_PRIMARY_FEATURE,
      request,
      { runId, operation: "recipeFlow" },
      ports,
    ),
  ).rejects.toMatchObject({
    // A transport failure is not an unusable answer: the fast tier's failure
    // surfaces instead of buying a stronger attempt.
    message: expect.stringMatching(
      new RegExp(`model: ${FAST_MODEL}.*route: openai.*operation: recipeFlow`),
    ),
    cause: providerError,
  });
});

// A refusal the funding ladder recovered from is not the call's failure, and a
// failed answer belongs to the model that actually answered.
it("reports a laddered failure against its answering model, not a recovered refusal", async () => {
  const faux = fauxProvider();
  const ports: StructuredRunPorts = {
    callTarget: (_model, call, _policy, onRefusedAttempt) => ({
      model: faux.getModel(),
      complete: async () => {
        if (!onRefusedAttempt) throw new Error("Expected the ladder");
        const answer = {
          ...faux.getModel(),
          role: "assistant" as const,
          content: [],
          api: "anthropic-messages" as const,
          provider: "anthropic",
          model: CHAT_PROVIDERS.anthropic.models.standard,
          timestamp: Date.now(),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        };
        call.onErrorResponse?.({
          status: 429,
          statusText: "Too Many Requests",
          body: "Synthetic stale subscription quota",
          retryAfter: null,
        });
        await onRefusedAttempt(
          { ...answer, stopReason: "error" },
          {
            route: "openai",
            model: FAST_MODEL,
            funding: "subscription",
            status: 429,
            refusal: {
              funding: "subscription",
              kind: "plan_quota",
              local: false,
              until: null,
            },
          },
        );
        return {
          ...answer,
          stopReason: "error" as const,
          errorMessage: "Synthetic invalid answer",
        };
      },
    }),
  };
  const failure = runStructuredFeature(
    RECIPE_FLOW_PRIMARY_FEATURE,
    request,
    { runId, operation: "recipeFlow" },
    ports,
  );
  await expect(failure).rejects.toThrow(
    new RegExp(
      `model: ${CHAT_PROVIDERS.anthropic.models.standard}, provider: anthropic.*: Synthetic invalid answer; recovered refusals: 429`,
      "u",
    ),
  );
});

it("retains response headers when a requested stream fails outside an observed error envelope", async () => {
  const providerError = new Error("Synthetic stream refusal");
  const faux = fauxProvider();
  const ports: StructuredRunPorts = {
    callTarget: (_model, call) => ({
      model: faux.getModel(),
      complete: async () => {
        call.onResponse?.(
          { gatewayLogId: null, gatewayCacheStatus: null },
          {
            status: 200,
            contentType: "application/json",
            requestId: "synthetic-request",
          },
        );
        throw providerError;
      },
    }),
  };
  await expect(
    runStructuredFeature(
      RECIPE_FLOW_PRIMARY_FEATURE,
      request,
      { runId, operation: "recipeFlow" },
      ports,
    ),
  ).rejects.toMatchObject({
    message: expect.stringContaining(
      'response wire: {"status":200,"contentType":"application/json","requestId":"synthetic-request"}',
    ),
    cause: providerError,
  });
});

it("keeps paid admission refusal as the terminal cause after a recovered subscription quota response", async () => {
  const budgetError = new Error("Synthetic durable allowance exhausted");
  const refusal = {
    status: 429,
    statusText: "Too Many Requests",
    body: "Synthetic subscription quota",
    retryAfter: "60",
  };
  const faux = fauxProvider();
  const ports: StructuredRunPorts = {
    callTarget: (_model, call, _policy, onRefusedAttempt) => ({
      model: faux.getModel(),
      complete: async () => {
        call.onResponse?.(
          { gatewayLogId: null, gatewayCacheStatus: null },
          {
            status: 429,
            contentType: "application/json",
            requestId: "recovered-request",
          },
        );
        call.onErrorResponse?.(refusal);
        if (!onRefusedAttempt) throw new Error("Missing funding ladder");
        await onRefusedAttempt(
          { ...respondWith({}), stopReason: "error" },
          {
            route: "openai",
            model: FAST_MODEL,
            funding: "subscription",
            status: 429,
            refusal: {
              funding: "subscription",
              kind: "plan_quota",
              local: false,
              until: null,
            },
          },
        );
        throw budgetError;
      },
    }),
  };
  await expect(
    runStructuredFeature(
      RECIPE_FLOW_PRIMARY_FEATURE,
      request,
      { runId, operation: "recipeFlow" },
      ports,
    ),
  ).rejects.toMatchObject({
    message: expect.stringContaining("Synthetic durable allowance exhausted"),
    cause: budgetError,
  });
});

describe("runStructuredFeature", () => {
  it.each([
    ["invalid"],
    ["image/avif", "http://localhost:9000/synthetic/source.avif"],
    [
      "image/avif",
      "http://localhost:9000/cdn-cgi/image/width=128,format=auto/synthetic/source.avif",
      "http://localhost:9000/synthetic/source.avif",
    ],
    ["image/png; charset=utf-8"],
  ])(
    "uses image bytes instead of upstream content type %s",
    async (contentType, url = "https://example.com/image", fetchUrl = url) => {
      const fetch = vi
        .spyOn(externalFetch, "fetchExternalResponse")
        .mockResolvedValue(
          new Response(syntheticPng, {
            headers: { "content-type": contentType },
          }),
        );
      try {
        const { calls, ports } = fakePorts([
          respondWith(PRODUCT_IDENTIFICATION_FIXTURE),
        ]);
        await runStructuredFeature(
          PRODUCT_IDENTIFICATION_FEATURE,
          {
            systemPrompts: ["Read image evidence."],
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "image",
                    source: { type: "url", value: url, mimeType: "image/avif" },
                  },
                ],
              },
            ],
          },
          { runId, operation: "suggestCategory" },
          ports,
        );
        expect(fetch).toHaveBeenCalledWith(fetchUrl);
        expect(calls[0]?.context.messages[0]?.content).toEqual([
          {
            type: "image",
            data: syntheticPng.toString("base64"),
            mimeType: "image/png",
          },
        ]);
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it("waits for device normalization of a bucket AVIF without calling the model", async () => {
    const avif = readFileSync(
      new URL(
        "../../../tests/e2e/fixtures/synthetic-white.avif",
        import.meta.url,
      ),
    );
    const fetch = vi
      .spyOn(externalFetch, "fetchExternalResponse")
      .mockResolvedValue(new Response(avif));
    const { calls, ports } = fakePorts([]);
    try {
      await expect(
        runStructuredFeature(
          LOCATION_DESCRIPTION_FEATURE,
          {
            systemPrompts: ["Describe the synthetic location."],
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "image",
                    source: {
                      type: "url",
                      value: "http://localhost:9000/synthetic/source.avif",
                    },
                  },
                ],
              },
            ],
          },
          { operation: "locationDescription" },
          ports,
        ),
      ).rejects.toSatisfy((error: unknown) => {
        let cause = error;
        while (cause instanceof Error && !(cause instanceof WorkDeferredError))
          cause = cause.cause;
        return cause instanceof WorkDeferredError && cause.reason === "device";
      });
      expect(calls).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  });

  it("passes transient inline receipt bytes to the provider without fetching a URL", async () => {
    const { calls, ports } = fakePorts([
      respondWith(PRODUCT_IDENTIFICATION_FIXTURE),
    ]);
    await runStructuredFeature(
      PRODUCT_IDENTIFICATION_FEATURE,
      {
        systemPrompts: ["Read receipt evidence."],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                source: {
                  type: "inline",
                  value: "JVBERi0xLjQ=",
                  mimeType: "application/pdf",
                },
              },
            ],
          },
        ],
      },
      { runId, operation: "mailbox-relevance" },
      ports,
    );
    expect(calls[0]?.context.messages[0]?.content).toEqual([
      { type: "image", data: "JVBERi0xLjQ=", mimeType: "application/pdf" },
    ]);
  });

  // Regression: pi-ai `structuredClone`s strict tool parameters before every
  // request; a TypeBox-wrapped schema carried a validator function and failed
  // every structured call in workerd while this fake path still passed.
  // Strict Claude tool use 400s on string length bounds, which pi-ai still
  // sends strict.
  it("keeps string length bounds out of the provider schema and enforces them on the answer", async () => {
    const { ports, calls } = fakePorts([
      respondWith({ text: "x".repeat(1201) }),
    ]);

    await expect(
      runStructuredFeature(
        RUN_SUMMARY_FEATURE,
        request,
        { runId, operation: "runSummary" },
        ports,
      ),
    ).rejects.toThrow("1200");

    expect(
      JSON.stringify(calls[0]?.context.tools?.[0]?.parameters),
    ).not.toMatch(/"(?:minLength|maxLength)"/);
    expect(
      JSON.stringify(
        structuredCacheKeyInput(RUN_SUMMARY_FEATURE, request).outputSchema,
      ),
    ).toBe(JSON.stringify(calls[0]?.context.tools?.[0]?.parameters));
  });

  it("strips synthetic nulls from both references while preserving explicit nullable values", async () => {
    const details = z
      .object({
        optional: z.string().optional(),
        nullable: z.string().nullable().optional(),
      })
      .meta({ id: "SyntheticOptionalDetails" });
    const spec = {
      ...RUN_SUMMARY_FEATURE,
      schema: z.object({ first: details, second: details }),
    };
    const { calls, ports } = fakePorts([
      respondWith({
        first: { optional: null, nullable: null },
        second: { optional: null, nullable: null },
      }),
    ]);
    await expect(
      runStructuredFeature(
        spec,
        request,
        { runId, operation: "runSummary" },
        ports,
      ),
    ).resolves.toEqual({
      first: { nullable: null },
      second: { nullable: null },
    });
    expect(calls[0]?.context.tools?.[0]?.parameters).toMatchObject({
      properties: {
        first: { $ref: "#/$defs/SyntheticOptionalDetails" },
        second: { $ref: "#/$defs/SyntheticOptionalDetails" },
      },
    });
  });

  it("hands pi-ai respond-tool parameters it can clone", async () => {
    const { calls, ports } = fakePorts([
      respondWith(PRODUCT_IDENTIFICATION_FIXTURE),
    ]);

    await runStructuredFeature(
      PRODUCT_IDENTIFICATION_FEATURE,
      request,
      { runId, operation: "suggestCategory" },
      ports,
    );

    const parameters = calls[0]?.context.tools?.[0]?.parameters;
    expect(parameters).toMatchObject({ type: "object" });
    expect(() => structuredClone(parameters)).not.toThrow();
  });
});

describe("runStructuredFeature repair", () => {
  const okContext = (): AiRunContext<unknown> => ({
    db,
    runId,
    operation: "suggestCategory",
    validate: () => ({ ok: true }),
  });

  it("shares one deadline across repair attempts and cancels a late answer", async () => {
    vi.useFakeTimers();
    try {
      const { ports } = fakePorts([
        respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "bad" }),
        respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "good" }),
      ]);
      expect(
        planStructuredRun(PRODUCT_IDENTIFICATION_FEATURE, {
          operation: "suggestCategory",
          ownAsk: true,
        }).call.requestTimeoutMs,
      ).toBe(30_000);
      const timeouts: (number | undefined)[] = [];
      const signals: (AbortSignal | undefined)[] = [];
      const delayed: StructuredRunPorts = {
        callTarget: (model, call, policy) => {
          const target = ports.callTarget(model, call, policy);
          timeouts.push(call.requestTimeoutMs);
          return {
            ...target,
            complete: async (context, options) => {
              signals.push(options.signal);
              await new Promise<void>((resolve) => setTimeout(resolve, 7_000));
              return target.complete(context, options);
            },
          };
        },
      };
      const answer = runStructuredFeature(
        PRODUCT_IDENTIFICATION_FEATURE,
        request,
        {
          operation: "suggestCategory",
          ownAsk: true,
          requestDeadlineMs: Date.now() + 10_000,
          validate: ({ reasoning }) =>
            reasoning === "bad"
              ? { ok: false, issues: ["ambiguous match"] }
              : { ok: true },
        },
        delayed,
      ).catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(14_000);
      expect(await answer).toEqual(
        new Error("Structured AI request exceeded its deadline"),
      );
      expect(timeouts).toEqual([10_000, 3_000]);
      expect(signals).toHaveLength(2);
      expect(signals[0]).toBe(signals[1]);
      expect(signals[0]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the first answer and places one call when validate passes", async () => {
    const { calls, ports } = fakePorts([
      respondWith(PRODUCT_IDENTIFICATION_FIXTURE),
    ]);

    const result = await runStructuredFeature(
      PRODUCT_IDENTIFICATION_FEATURE,
      request,
      okContext(),
      ports,
    );

    expect(result).toEqual(PRODUCT_IDENTIFICATION_FIXTURE);
    expect(calls).toHaveLength(1);
  });

  it("leaves plain calls unaffected when the caller passes no validate", async () => {
    const { calls, ports } = fakePorts([
      respondWith({
        ...PRODUCT_IDENTIFICATION_FIXTURE,
        reasoning: "never repaired",
      }),
      respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "unused" }),
    ]);

    const result = await runStructuredFeature(
      PRODUCT_IDENTIFICATION_FEATURE,
      request,
      { db, runId, operation: "suggestCategory" },
      ports,
    );

    expect(result.reasoning).toBe("never repaired");
    expect(calls).toHaveLength(1);
  });

  it("repairs once when validate rejects the first answer, then returns the second", async () => {
    const { calls, ports } = fakePorts([
      respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "bad" }),
      respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "good" }),
    ]);
    const result = await runStructuredFeature(
      PRODUCT_IDENTIFICATION_FEATURE,
      request,
      {
        db,
        runId,
        operation: "suggestCategory",
        validate: ({ reasoning }) =>
          reasoning === "bad"
            ? {
                ok: false,
                issues: ["operation op-x references unknown operation setup-y"],
              }
            : { ok: true },
      },
      ports,
    );

    expect(result).toMatchObject({ reasoning: "good" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.call.skipCache).toBeUndefined();
    expect(calls[1]!.call.skipCache).toBe(true);

    // The first call is the caller's own request, untouched.
    expect(calls[0]!.context.messages).toHaveLength(request.messages.length);

    // The second call appends one turn naming the issue and the rejected
    // answer, on top of the original messages — it does not replace them.
    const repairMessages = calls[1]!.context.messages;
    expect(repairMessages).toHaveLength(request.messages.length + 1);
    const repairTurn = repairMessages.at(-1);
    if (!repairTurn || repairTurn.role !== "user") {
      throw new Error("The repair turn must be a user message.");
    }
    const repairText = userMessageText(repairTurn);
    expect(repairText).toContain(
      "operation op-x references unknown operation setup-y",
    );
    expect(repairText).toContain("bad");
    expect(repairText).toMatch(/corrected, complete answer/i);
  });

  it("plans explicit tier, direct override, and pinned override policies", () => {
    expect(
      planStructuredRun(PRODUCT_IDENTIFICATION_FEATURE, {
        operation: "suggestCategory",
      }).policy,
    ).toEqual({ mode: "tier", funding: undefined });

    const overridden = {
      ...PRODUCT_IDENTIFICATION_FEATURE,
      model: CHAT_PROVIDERS.anthropic.models.standard,
    };
    expect(
      planStructuredRun(overridden, {
        operation: "suggestCategory",
      }).policy,
    ).toEqual({ mode: "direct" });
    expect(
      planStructuredRun(overridden, {
        operation: "suggestCategory",
        funding: "included",
      }).policy,
    ).toEqual({ mode: "pinned", funding: "included" });
  });

  const createPiTarget = (
    model: Parameters<typeof getChatModelConfig>[0],
    policy: NonNullable<Parameters<typeof cubbyPiProviders>[1]>["policy"],
    fetchFor: Parameters<typeof cubbyPiProviders>[0],
    onRefusedAttempt?: NonNullable<
      Parameters<typeof cubbyPiProviders>[1]
    >["onRefusedAttempt"],
  ) => {
    const models = createModels();
    for (const provider of cubbyPiProviders(fetchFor, {
      policy,
      ...(onRefusedAttempt ? { onRefusedAttempt } : {}),
    }))
      models.setProvider(provider);
    const resolved = models.getModel(
      getChatModelConfig(model).gatewayProvider,
      model,
    )!;
    return { models, resolved };
  };

  it("keeps local refusals out of usage and does not pause for funding on 500 balance prose", async () => {
    const recordFeatureUsage = usageModule.recordFeatureUsage;
    const usageSpy = vi
      .spyOn(usageModule, "recordFeatureUsage")
      .mockImplementation(async (spec, ctx, outcome) => {
        if (outcome.refusal?.local)
          await recordFeatureUsage(spec, ctx, outcome);
      });
    const stopSpy = vi
      .spyOn(fundingWait, "stopForFunding")
      .mockRejectedValue(new Error("unexpected stopForFunding"));
    try {
      const ports: StructuredRunPorts = {
        callTarget: (model, call, policy, onRefusedAttempt) => {
          const { models, resolved } = createPiTarget(
            model,
            policy,
            (_route, _unbilled, funding) => async () => {
              if (funding === "openai_credit")
                return creditRefusedResponse(
                  {
                    until: Date.parse("2099-01-01T00:00:00Z"),
                    reason: "recorded local openai credit hold",
                  },
                  "openai_credit",
                );
              if (funding === "subscriber_credit")
                return creditRefusedResponse(
                  {
                    until: Date.parse("2099-01-01T00:00:00Z"),
                    reason: "recorded local claude credit hold",
                  },
                  "subscriber_credit",
                );
              if (funding === "subscription")
                return Response.json(
                  { error: { type: "cubby_plan_budget_reached" } },
                  { status: 429 },
                );
              call.onErrorResponse?.({
                status: 500,
                statusText: "Internal Server Error",
                body: '{"error":{"message":"Your prepayment credits are depleted."}}',
                retryAfter: null,
              });
              return new Response(
                '{"error":{"message":"Your prepayment credits are depleted."}}',
                {
                  status: 500,
                  headers: { "content-type": "application/json" },
                },
              );
            },
            onRefusedAttempt,
          );
          return {
            model: resolved,
            complete: (context, options) =>
              models.complete(resolved, context, { ...options, maxRetries: 0 }),
          };
        },
      };

      await expect(
        runStructuredFeature(
          RECIPE_FLOW_PRIMARY_FEATURE,
          request,
          { db, runId, ownAsk: true, operation: "recipeFlow" },
          ports,
        ),
      ).rejects.toThrow(/500/);

      // All 3 recovered refusals were local (suppressed inside recordFeatureUsage);
      // only the remote final-rung HTTP 500 reached the usage recorder as 1 failed
      // remote request, and HTTP 500 balance prose never triggered stopForFunding.
      const outcomes = usageSpy.mock.calls.map(([, , outcome]) => outcome);
      expect(outcomes.filter((outcome) => outcome.refusal?.local)).toHaveLength(
        3,
      );
      const remote = outcomes.filter((outcome) => !outcome.refusal?.local);
      expect(remote).toHaveLength(1);
      expect(remote[0]).toMatchObject({
        funding: "google_credit",
        httpStatus: 500,
        status: "failed",
      });
      expect(stopSpy).not.toHaveBeenCalled();
    } finally {
      usageSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  // Regression: an internal retry that receives HTTP 200 after an earlier 429
  // must clear responseFailure so a subsequent parse failure does not pause
  // the Run or report the stale 429 status/body.
  it("clears stale responseFailure when a subsequent 2xx response fails parsing", async () => {
    const usageSpy = vi
      .spyOn(usageModule, "recordFeatureUsage")
      .mockResolvedValue(undefined);
    const stopSpy = vi
      .spyOn(fundingWait, "stopForFunding")
      .mockRejectedValue(new Error("unexpected stopForFunding"));
    try {
      const ports: StructuredRunPorts = {
        callTarget: (model, call, policy) => {
          const { resolved } = createPiTarget(
            model,
            policy,
            () => async () => new Response(),
          );
          return {
            model: resolved,
            complete: async () => {
              // Attempt 1 failed with 429 credit refusal, then an internal retry got 200.
              call.onResponse?.(
                { gatewayLogId: "log-429", gatewayCacheStatus: null },
                {
                  status: 429,
                  contentType: "application/json",
                  requestId: null,
                },
              );
              call.onErrorResponse?.({
                status: 429,
                statusText: "Too Many Requests",
                body: '{"error":{"code":"credit_balance_exhausted"}}',
                retryAfter: null,
              });
              call.onResponse?.(
                { gatewayLogId: "log-200", gatewayCacheStatus: null },
                {
                  status: 200,
                  contentType: "application/json",
                  requestId: null,
                },
              );
              return {
                role: "assistant",
                content: [{ type: "text", text: "not a tool call" }],
                api: resolved.api,
                provider: resolved.provider,
                model: resolved.id,
                usage: {
                  input: 10,
                  output: 5,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 15,
                  cost: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: 0,
                  },
                },
                stopReason: "stop",
                timestamp: Date.now(),
              };
            },
          };
        },
      };

      await expect(
        runStructuredFeature(
          RECIPE_FLOW_PRIMARY_FEATURE,
          request,
          { db, runId, ownAsk: true, operation: "recipeFlow" },
          ports,
        ),
      ).rejects.toThrow(/tool call/i);

      expect(stopSpy).not.toHaveBeenCalled();
      const outcome = usageSpy.mock.calls[0]?.[2];
      expect(outcome?.httpStatus).toBeUndefined();
      expect(outcome?.failure).not.toContain("credit_balance_exhausted");
    } finally {
      usageSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  // Regression: a caller that selects one funding source per attempt (e.g.,
  // image descriptions retrying another provider) must see the refusal instead
  // of having the Run paused before other sources are tried.
  it("does not pause the Run on a single pinned funding source refusal", async () => {
    const usageSpy = vi
      .spyOn(usageModule, "recordFeatureUsage")
      .mockResolvedValue(undefined);
    const stopSpy = vi
      .spyOn(fundingWait, "stopForFunding")
      .mockRejectedValue(new Error("unexpected stopForFunding"));
    try {
      const ports: StructuredRunPorts = {
        callTarget: (model, call, policy, onRefusedAttempt) => {
          const { models, resolved } = createPiTarget(
            model,
            policy,
            () => async () => {
              call.onErrorResponse?.({
                status: 429,
                statusText: "Too Many Requests",
                body: '{"error":{"code":"credit_balance_exhausted"}}',
                retryAfter: null,
              });
              return new Response(
                '{"error":{"code":"credit_balance_exhausted"}}',
                {
                  status: 429,
                  headers: { "content-type": "application/json" },
                },
              );
            },
            onRefusedAttempt,
          );
          return {
            model: resolved,
            complete: (context, options) =>
              models.complete(resolved, context, { ...options, maxRetries: 0 }),
          };
        },
      };

      await expect(
        runStructuredFeature(
          RECIPE_FLOW_PRIMARY_FEATURE,
          request,
          {
            db,
            runId,
            ownAsk: true,
            operation: "recipeFlow",
            funding: "openai_credit",
          },
          ports,
        ),
      ).rejects.toThrow(/429|credit/i);
      expect(stopSpy).not.toHaveBeenCalled();
    } finally {
      usageSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  // Regression: Cloudflare AI Gateway returns HTTP 400 when BYOK-only rejects
  // an unconfigured credit alias. Preserve GatewayProviderStopError("configuration")
  // in the terminal error chain so Run executors and fill jobs recognize it.
  it("preserves GatewayProviderStopError('configuration') on a structured HTTP 400 missing-BYOK response", async () => {
    const usageSpy = vi
      .spyOn(usageModule, "recordFeatureUsage")
      .mockResolvedValue(undefined);
    const stopSpy = vi
      .spyOn(fundingWait, "stopForFunding")
      .mockRejectedValue(new Error("unexpected stopForFunding"));
    try {
      const missingByokBody =
        "Provider 'openai' has no BYOK credential named 'subscriber-credit'.";
      const ports: StructuredRunPorts = {
        callTarget: (model, call, policy, onRefusedAttempt) => {
          const models = createModels();
          for (const provider of cubbyPiProviders(
            () => async () => {
              call.onErrorResponse?.({
                status: 400,
                statusText: "Bad Request",
                body: missingByokBody,
                retryAfter: null,
              });
              return new Response(missingByokBody, { status: 400 });
            },
            { policy, onRefusedAttempt },
          ))
            models.setProvider(provider);
          const resolved = models.getModel(
            getChatModelConfig(model).gatewayProvider,
            model,
          )!;
          return {
            model: resolved,
            complete: (context, options) =>
              models.complete(resolved, context, { ...options, maxRetries: 0 }),
          };
        },
      };

      let caught: unknown;
      try {
        await runStructuredFeature(
          RECIPE_FLOW_PRIMARY_FEATURE,
          request,
          { db, runId, ownAsk: true, operation: "recipeFlow" },
          ports,
        );
      } catch (error) {
        caught = error;
      }
      const configStop = findErrorCause(
        caught,
        (cause): cause is GatewayProviderStopError =>
          cause instanceof GatewayProviderStopError,
      );
      expect(configStop).toBeInstanceOf(GatewayProviderStopError);
      expect(configStop?.kind).toBe("configuration");
      expect(configStop?.status).toBe(400);
      expect(stopSpy).not.toHaveBeenCalled();
    } finally {
      usageSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  it("throws with the issues when validate rejects the repair too", async () => {
    const { calls, ports } = fakePorts([
      respondWith({ ...PRODUCT_IDENTIFICATION_FIXTURE, reasoning: "bad-1" }),
      respondWith({
        ...PRODUCT_IDENTIFICATION_FIXTURE,
        reasoning: "still-bad",
      }),
    ]);
    const ctx: AiRunContext<unknown> = {
      db,
      runId,
      operation: "suggestCategory",
      validate: () => ({ ok: false, issues: ["still missing a field"] }),
    };

    await expect(
      runStructuredFeature(PRODUCT_IDENTIFICATION_FEATURE, request, ctx, ports),
    ).rejects.toThrow(/still missing a field/);
    expect(calls).toHaveLength(2);
  });
});

/** `content is string` is the one shape `isInsideTypeGuard` recognizes as a
 * type guard, so the `typeof` narrowing this needs lives in its own
 * predicate function rather than inline. */
function isStringContent(content: UserMessage["content"]): content is string {
  return typeof content === "string";
}

function userMessageText(message: UserMessage): string {
  return isStringContent(message.content) ? message.content : "";
}

it.each([
  [0, 0],
  [-1, 0],
  [0, 2],
])("rejects malformed embedding positions %j and %j", async (first, second) => {
  await expect(
    runEmbeddingFeature(
      { feature: "synthetic-batch", model: DEFAULT_EMBEDDING_MODEL },
      {
        texts: ["first synthetic record", "second synthetic record"],
        dimensions: 1,
        cache: false,
        embed: async () => ({
          embeddings: [
            { index: first, vector: [1] },
            { index: second, vector: [2] },
          ],
        }),
      },
      { operation: "synthetic-batch" },
    ),
  ).rejects.toThrow(/embedding response.*position/i);
});

// Oversized notes must not poison a provider batch or change source text. Query
// and background callers share this admission boundary and preserve input order.
it("budgets oversized embedding inputs before provider submission", async () => {
  const { Tiktoken } = await import("js-tiktoken/lite");
  const { default: ranks } = await import("js-tiktoken/ranks/cl100k_base");
  const encoder = new Tiktoken(ranks);
  const original =
    "product: Synthetic cabinet\nnotes: " +
    "工具🙂 <|endoftext|> ".repeat(4000);
  const batches: string[][] = [];
  const result = await runEmbeddingFeature(
    { feature: "synthetic-budget", model: DEFAULT_EMBEDDING_MODEL },
    {
      texts: [original, "small", original + "tail edit"],
      dimensions: 1,
      cache: false,
      embed: async (texts) => {
        batches.push(texts);
        for (const text of texts) {
          expect(encoder.encode(text, [], []).length).toBeLessThanOrEqual(8191);
          expect(original.startsWith(text) || text === "small").toBe(true);
        }
        return {
          embeddings: texts.map((text, index) => ({
            index,
            vector: [text === "small" ? 2 : 1],
          })),
        };
      },
    },
    { operation: "synthetic-budget" },
  );
  expect(batches.flat()).toHaveLength(2);
  expect(batches.flat()[0]).toMatch(/^product: Synthetic cabinet/);
  expect(result).toEqual([[1], [2], [1]]);
  expect(original.length).toBeGreaterThan(batches.flat()[0]!.length);
});

// A queued Ask runs from its stored parameters, including an overridden tier.
describe("queued model request", () => {
  it("captures output policy changes in a prepared field question", async () => {
    const { captureAiInput, withAiInputs, preparedQuestion } =
      await import("./evaluation-inputs");
    const capture = (maxTokens: number) =>
      withAiInputs(true, () =>
        captureAiInput(
          { ...LOCATION_DESCRIPTION_FEATURE, maxTokens },
          "synthetic-policy",
          request,
        ),
      );
    const first = (await capture(333)).questions[0]!;
    expect(first.policy).toMatchObject({
      tier: LOCATION_DESCRIPTION_FEATURE.tier,
      maxTokens: 333,
      outputRevision: z.toJSONSchema(LOCATION_DESCRIPTION_FEATURE.schema),
    });
    // Claim parsing restores schema keys, but JSONB also reorders record keys.
    const stored = preparedQuestion.parse({
      ...first,
      policy: Object.fromEntries(Object.entries(first.policy ?? {}).reverse()),
    });
    expect(stored).toEqual(first);
    expect(JSON.stringify(stored)).not.toBe(JSON.stringify(first));
    const unchanged = await withAiInputs(
      false,
      () =>
        captureAiInput(
          { ...LOCATION_DESCRIPTION_FEATURE, maxTokens: 333 },
          "synthetic-policy",
          request,
        ),
      { expected: [stored] },
    );
    expect(unchanged.questions).toEqual([first]);
    const { WorkEvidenceObsoleteError } =
      await import("~/server/errors/work-errors");
    await expect(
      withAiInputs(
        false,
        () =>
          captureAiInput(
            { ...LOCATION_DESCRIPTION_FEATURE, maxTokens: 334 },
            "synthetic-policy",
            request,
          ),
        { expected: [stored] },
      ),
    ).rejects.toBeInstanceOf(WorkEvidenceObsoleteError);
  });
});
