import { AdmissionDatabaseFault } from "@cubby/schemas/purchase-agent-services";
import {
  CHAT_PROVIDERS,
  QUALITY_MODEL,
  STANDARD_MODEL,
} from "@cubby/schemas/values/ai/models";
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it, vi } from "vite-plus/test";

import { chatAttemptOutcome, piTokenUsage } from "~/server/ai/pi-providers";

import { createContextRecorder } from "./context-breakdown";
import {
  cubbyAgentModel,
  createCubbyGatewayFetch,
  cubbyAgentProviders,
} from "./cubby-ai-provider";
import type { AgentGateway } from "./environment";
import { withHostedWebSearch } from "./web-research";

const gateway = (send: AgentGateway["send"]): AgentGateway => ({
  id: "cubby",
  environment: "production",
  send,
});

const completedResponse = (headers: Record<string, string> = {}) =>
  new Response(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "example-response",
        status: "completed",
        output: [],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    })}\n\n`,
    { headers: { "content-type": "text/event-stream", ...headers } },
  );

describe("createCubbyGatewayFetch", () => {
  // Fixed evals must select Responses before pi serializes an Opus-pinned
  // coordinator, and must not retry the candidate through credit funding.
  it.each([
    { outcome: "success", response: completedResponse, stopReason: "stop" },
    {
      outcome: "quota refusal",
      response: () =>
        Response.json(
          { error: { message: "Your credit balance is too low" } },
          { status: 400 },
        ),
      stopReason: "error",
    },
  ])(
    "keeps fixed evals on Responses with $outcome even when production pins Opus",
    async ({ response, stopReason }) => {
      const requests: Array<{
        path: string;
        body: unknown;
        credit: string | null;
      }> = [];
      const models = createModels();
      for (const provider of cubbyAgentProviders({
        policy: { mode: "direct" },
        gateway: () =>
          gateway(async () => {
            throw new Error("Unexpected production gateway");
          }),
        recorder: createContextRecorder(),
        testModel: {
          fetch: async (request) => {
            requests.push({
              path: new URL(request.url).pathname,
              body: await request.json(),
              credit: request.headers.get("cf-aig-byok-alias"),
            });
            return response();
          },
        },
      }))
        models.setProvider(provider);
      const selected = cubbyAgentModel(STANDARD_MODEL, "openai-responses");
      const model = models.getModel(selected.provider, selected.modelId);
      if (!model) throw new Error("Missing test model");
      const result = await models.complete(
        model,
        { messages: [] },
        { maxRetries: 0 },
      );
      expect(result.stopReason).toBe(stopReason);
      expect(requests).toEqual([
        {
          path: "/openai/responses",
          body: expect.objectContaining({ model: QUALITY_MODEL, input: [] }),
          credit: "subscriber-credit",
        },
      ]);
    },
  );

  it.each(["complete", "completeSimple"] as const)(
    "resumes a hosted cohort turn via %s after the default SDK request timeout",
    async (method) => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const send = vi.fn(completedResponse);
      const models = createModels();
      for (const provider of cubbyAgentProviders({
        policy: { mode: "tier" },
        hostedTimeoutMs: () => 75 * 60_000,
        modelTurn: async (_request, transmit, signal) => {
          entered.resolve();
          await resume.promise;
          signal.throwIfAborted();
          return transmit();
        },
        gateway: () => gateway(async () => send()),
        recorder: createContextRecorder(),
      }))
        models.setProvider(provider);
      const selected = cubbyAgentModel(QUALITY_MODEL);
      const model = models.getModel(selected.provider, selected.modelId);
      if (!model) throw new Error("Missing test model");

      vi.useFakeTimers();
      try {
        const answer = models[method](
          model,
          { messages: [] },
          { maxRetries: 0 },
        );
        await entered.promise;
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        expect(send).not.toHaveBeenCalled();
        resume.resolve();
        expect((await answer).stopReason).toBe("stop");
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        resume.resolve();
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    "keeps included-only funding across coordinator and hosted search (included only %s)",
    async (includedOnly) => {
      const attempts: Array<string | null> = [];
      const hosted = vi.fn(async () => {});
      const paid = vi.fn(async () => {
        if (includedOnly) throw new Error("Paid fallback refused");
      });
      let allowPaid = true;
      const models = createModels();
      for (const provider of cubbyAgentProviders({
        policy: {
          mode: "tier",
          funding: () => (allowPaid ? undefined : "included"),
        },
        transportPolicy: () => ({
          beforeRequest: async ({ metered }) => {
            if (metered) await paid();
          },
          beforeHostedSearchRequest: hosted,
        }),
        gateway: () =>
          gateway(async () => {
            throw new Error("Unexpected production gateway");
          }),
        recorder: createContextRecorder(),
        testModel: {
          fetch: async (request) => {
            const source = request.headers.get("x-cubby-inference-funding");
            attempts.push(source);
            if (source === "openai_credit")
              return Response.json(
                { error: { code: "credit_balance_exhausted" } },
                { status: 429 },
              );
            if (source === "subscriber_credit")
              return Response.json(
                {
                  error: {
                    type: "invalid_request_error",
                    message: "Your credit balance is too low",
                  },
                },
                { status: 400 },
              );
            if (source === "subscription")
              return Response.json(
                {
                  error: {
                    code: "usage_limit_reached",
                    message: "Synthetic quota",
                  },
                },
                { status: 429 },
              );
            if (source === "google_credit")
              return Response.json(
                {
                  error: {
                    code: 402,
                    message: "Your prepayment credits are depleted.",
                  },
                },
                { status: 402 },
              );
            return completedResponse();
          },
        },
      }))
        models.setProvider(provider);
      allowPaid = !includedOnly;
      const selected = cubbyAgentModel(QUALITY_MODEL);
      const model = models.getModel(selected.provider, selected.modelId);
      if (!model) throw new Error("Missing test model");
      for (const search of [false, true]) {
        attempts.length = 0;
        hosted.mockClear();
        paid.mockClear();
        const result = await models.completeSimple(
          model,
          {
            messages: [
              { role: "user", content: "Synthetic request", timestamp: 0 },
            ],
          },
          {
            maxRetries: 0,
            ...(search && { requiresHostedSearch: true as const }),
            onPayload: (payload, route) =>
              search ? withHostedWebSearch(payload, route.api) : undefined,
          },
        );
        expect(attempts).toEqual([
          "openai_credit",
          "subscriber_credit",
          "subscription",
          ...(search ? [] : ["google_credit"]),
        ]);
        expect(result.stopReason).toBe("error");
        expect(chatAttemptOutcome(result)?.refusal).not.toBeNull();
        expect(paid).not.toHaveBeenCalled();
        expect(hosted.mock.calls.length > 0).toBe(search);
      }
    },
  );

  // Merely having a live/scripted peer must not disable production funding.
  it("retains credit-first fallback for an ordinary coupled peer", async () => {
    const requests: Array<{ path: string; credit: string | null }> = [];
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "tier" },
      gateway: () =>
        gateway(async () => {
          throw new Error("Unexpected production gateway");
        }),
      recorder: createContextRecorder(),
      testModel: {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          requests.push({
            path,
            credit: request.headers.get("cf-aig-byok-alias"),
          });
          if (request.headers.get("cf-aig-byok-alias") !== "subscriber-credit")
            return completedResponse();
          return path.startsWith("/anthropic/")
            ? Response.json(
                {
                  error: {
                    type: "invalid_request_error",
                    message: "Your credit balance is too low",
                  },
                },
                { status: 400 },
              )
            : Response.json(
                { error: { code: "credit_balance_exhausted" } },
                { status: 429 },
              );
        },
      },
    }))
      models.setProvider(provider);
    const selected = cubbyAgentModel(QUALITY_MODEL);
    const model = models.getModel(selected.provider, selected.modelId);
    if (!model) throw new Error("Missing test model");
    const result = await models.completeSimple(
      model,
      { messages: [] },
      { maxRetries: 0 },
    );
    expect(result.stopReason).not.toBe("error");
    expect(requests).toEqual([
      { path: "/openai/responses", credit: "subscriber-credit" },
      { path: "/anthropic/v1/messages", credit: "subscriber-credit" },
      { path: "/openai/responses", credit: null },
    ]);
  });

  it("preserves named credit controls through the live model peer", async () => {
    let headers = new Headers();
    const send = createCubbyGatewayFetch("anthropic", {
      funding: "subscriber_credit",
      gateway: () =>
        gateway(async () => {
          throw new Error("Unexpected production gateway");
        }),
      testModel: {
        fetch: async (request) => {
          headers = request.headers;
          return Response.json({});
        },
      },
    });
    await send("https://ai-gateway.invalid/anthropic/v1/messages", {
      method: "POST",
      body: "{}",
    });
    expect(headers.get("cf-aig-byok-alias")).toBe("subscriber-credit");
    expect(headers.get("cf-aig-no-wholesale")).toBe("true");
    expect(headers.has("x-api-key")).toBe(false);
  });

  it.each([
    ["openai", "responses", undefined, { parallel_tool_calls: false }],
    ["openai", "responses", true, { parallel_tool_calls: true }],
    [
      "anthropic",
      "messages",
      undefined,
      { tool_choice: { type: "auto", disable_parallel_tool_use: true } },
    ],
    ["anthropic", "messages", true, {}],
  ] as const)(
    "asks %s for one call per round unless the Run takes several (%s, %s)",
    async (route, path, several, expected) => {
      let sent: unknown;
      const send = createCubbyGatewayFetch(route, {
        gateway: () =>
          gateway(async () => {
            throw new Error("Unexpected production gateway");
          }),
        ...(several && { severalCalls: () => several }),
        testModel: {
          fetch: async (request) => {
            sent = await request.json();
            return Response.json({});
          },
        },
      });
      const body = { tools: [{ name: "inspect" }], messages: [] };
      await send(`https://ai-gateway.invalid/${route}/v1/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      expect(sent).toEqual({ ...body, ...expected });
    },
  );

  // Regression: a household AI budget stop threw inside fetch, so the provider
  // SDK reported "Connection error." and pi retried it as a network fault.
  it("reports an admission refusal's own reason to the coordinator", async () => {
    const run = vi.fn(async () => completedResponse());
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "direct" },
      gateway: () => gateway(run),
      recorder: createContextRecorder(),
      subscription: async () => null,
      beforeRequest: async () => {
        throw new Error("AI budget reached: synthetic window");
      },
    }))
      models.setProvider(provider);
    const selected = cubbyAgentModel(QUALITY_MODEL);
    const model = models.getModel(selected.provider, selected.modelId);
    if (!model) throw new Error("Missing test model");
    const result = await models.complete(
      model,
      { messages: [] },
      { maxRetries: 0 },
    );
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain(
      "AI budget reached: synthetic window",
    );
    expect(run).not.toHaveBeenCalled();
  });

  // Regression (2026-11-09): a final 403 here failed the Run without retry.
  it("answers an admission database fault with a retryable 502", async () => {
    const run = vi.fn(async () => completedResponse());
    const response = await createCubbyGatewayFetch("openai", {
      gateway: () => gateway(run),
      subscription: async () => null,
      beforeRequest: async () => {
        throw new AdmissionDatabaseFault("Failed query: select 1", {
          cause: new Error("timeout"),
        });
      },
    })("https://api.openai.com/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "synthetic-model", input: [] }),
    });
    expect(response.status).toBe(502);
    expect(await response.text()).toMatch(/cubby_transport_failed/);
    expect(run).not.toHaveBeenCalled();
  });

  it("stops subscription-required research when the plan is disconnected", async () => {
    const run = vi.fn(async () => completedResponse());
    const options = {
      gateway: () => gateway(run),
      subscription: async () => null,
      funding: "subscription" as const,
    };
    const response = await createCubbyGatewayFetch("openai", options)(
      "https://api.openai.com/v1/responses",
      {
        method: "POST",
        body: JSON.stringify({ model: QUALITY_MODEL, input: [] }),
      },
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      error: { code: "subscription_unavailable" },
    });
    expect(run).not.toHaveBeenCalled();
  });

  // Subscription and included-credit responses must not acquire charged API
  // prices in the persisted pi transcript while retaining standard cost.
  it("normalizes subscription and credit costs before forwarding terminal events", async () => {
    const planModels = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "direct", funding: "subscription" },
      gateway: () => gateway(async () => completedResponse()),
      recorder: createContextRecorder(),
      subscription: async (_body, options) => {
        options?.onSelected?.();
        return completedResponse();
      },
    }))
      planModels.setProvider(provider);
    const planModel = planModels.getModel("openai", QUALITY_MODEL);
    if (!planModel) throw new Error("Missing test model");
    const stream = planModels.stream(planModel, { messages: [] });
    let terminalCost: number | undefined;
    for await (const event of stream) {
      if (event.type === "done") terminalCost = event.message.usage.cost.total;
    }
    expect(terminalCost).toBe(0);
    expect((await stream.result()).usage.cost.total).toBe(0);

    const creditModels = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "direct" },
      gateway: () => gateway(async () => completedResponse()),
      recorder: createContextRecorder(),
    }))
      creditModels.setProvider(provider);
    const creditModel = creditModels.getModel("openai", QUALITY_MODEL);
    if (!creditModel) throw new Error("Missing test model");
    const credit = await creditModels.complete(creditModel, { messages: [] });
    expect(credit.usage.cost.total).toBe(0);
    expect(piTokenUsage(credit).standardCost).toBeGreaterThan(0);
  });

  // Selecting the plan precedes quota refusal. A refused subscription advances
  // to Google credit and records its standard comparison without charging.
  it.each(["http429", "pre-output-stream"] as const)(
    "advances to Google credit after a selected subscription refuses quota through %s",
    async (protocol) => {
      const transports: string[] = [];
      const google = vi.fn(
        () =>
          new Response(
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: { role: "model", parts: [{ text: "ok" }] },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 20,
                totalTokenCount: 120,
              },
            })}\n\n`,
            {
              headers: {
                "content-type": "text/event-stream",
                "cf-aig-log-id": "synthetic-google-log",
              },
            },
          ),
      );
      const run: AgentGateway["send"] = async (provider) => {
        if (provider === "openai")
          return Response.json(
            { error: { code: "credit_balance_exhausted" } },
            { status: 429 },
          );
        if (provider === "anthropic")
          return Response.json(
            { error: { message: "Your credit balance is too low" } },
            { status: 400 },
          );
        return google();
      };
      const models = createModels();
      for (const provider of cubbyAgentProviders({
        policy: { mode: "tier" },
        gateway: () => gateway(run),
        recorder: createContextRecorder(),
        subscription: async (_body, options) => {
          options?.onSelected?.();
          if (protocol === "pre-output-stream") {
            const events = [
              {
                type: "response.created",
                response: { status: "in_progress", output: [] },
              },
              {
                type: "response.in_progress",
                response: { status: "in_progress", output: [] },
              },
              {
                type: "invalid_request_error",
                code: "subscription_sharing_usage_limit_exceeded",
                message: "Synthetic plan allowance exhausted",
                param: null,
              },
            ];
            return new Response(
              new TextEncoder().encode(
                events
                  .map(
                    (event) =>
                      `event: ${event.type === "invalid_request_error" ? "error" : event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                  )
                  .join(""),
              ),
            );
          }
          return new Response(
            JSON.stringify({
              error: {
                code: "subscription_sharing_usage_limit_exceeded",
                message: "Synthetic plan allowance exhausted",
              },
            }),
            { status: 429 },
          );
        },
        onTransport: (transport) => transports.push(transport),
      }))
        models.setProvider(provider);
      const model = models.getModel("openai", QUALITY_MODEL);
      if (!model) throw new Error("Missing test model");
      const stream = models.stream(model, {
        messages: [
          { role: "user", content: "Synthetic request", timestamp: 0 },
        ],
      });
      let terminalCost: number | undefined;
      for await (const event of stream)
        if (event.type === "done")
          terminalCost = event.message.usage.cost.total;
      const result = await stream.result();
      expect(result.errorMessage).toBeUndefined();
      expect(terminalCost).toBe(0);
      expect(piTokenUsage(result).standardCost).toBeGreaterThan(0);
      expect(transports).toEqual(["gateway", "gateway", "chatgpt", "gateway"]);
      expect(google).toHaveBeenCalledOnce();
    },
  );
  // A gateway cache HIT is not billed, but it still rode the gateway and its
  // log id is the usage row's correlation handle.
  it("zeroes a cached generation's cost, keeps gateway transport, and reports the log id", async () => {
    const transports: string[] = [];
    const observed: unknown[] = [];
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "direct" },
      gateway: () =>
        gateway(async () =>
          completedResponse({
            "cf-aig-log-id": "example-log",
            "cf-aig-cache-status": "HIT",
          }),
        ),
      recorder: createContextRecorder(),
      onTransport: (transport) => transports.push(transport),
      onResponse: (info) => observed.push(info),
    }))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error("Missing test model");
    const message = await models.complete(model, { messages: [] });
    expect(message.usage.cost.total).toBe(0);
    expect(message.usage.input).toBe(100);
    expect(transports).toEqual(["gateway"]);
    expect(observed).toEqual([
      { gatewayLogId: "example-log", gatewayCacheStatus: "hit" },
    ]);
  });

  // A plan response whose Answer failed to publish is replayed from its Ask's
  // cache; the replay places no call and keeps the original's unbilled plan.
  it("bills a replayed plan turn as the plan, with one model call", async () => {
    const transports: string[] = [];
    let planCalls = 0;
    let stored:
      | { status: number; headers: [string, string][]; body: string }
      | undefined;
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "direct", funding: "subscription" },
      gateway: () =>
        gateway(async () => {
          throw new Error("Unexpected gateway call");
        }),
      recorder: createContextRecorder(),
      subscription: async (_body, options) => {
        planCalls += 1;
        options?.onSelected?.();
        return completedResponse();
      },
      onTransport: (transport) => transports.push(transport),
      modelTurn: async (_request, send) => {
        if (stored)
          return new Response(stored.body, {
            status: stored.status,
            headers: stored.headers,
          });
        const response = await send();
        stored = {
          status: response.status,
          headers: [...response.headers],
          body: await response.text(),
        };
        throw new Error("Synthetic publication failure");
      },
    }))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error("Missing test model");
    const failed = await models.complete(
      model,
      { messages: [] },
      { maxRetries: 0 },
    );
    expect(failed.stopReason).toBe("error");
    expect(failed.usage.input).toBe(0);
    const replayed = await models.complete(
      model,
      { messages: [] },
      { maxRetries: 0 },
    );
    expect(replayed.usage.input).toBe(100);
    expect(replayed.usage.cost.total).toBe(0);
    expect(transports).toEqual(["chatgpt", "chatgpt"]);
    expect(planCalls).toBe(1);
  });

  it("keeps a connected plan's failure on chatgpt without a gateway retry", async () => {
    const run = vi.fn(async () => new Response("stream"));
    const transports: string[] = [];
    const gatewayFetch = createCubbyGatewayFetch("openai", {
      gateway: () => gateway(run),
      subscription: async (_body, options) => {
        options?.onSelected?.();
        throw new Error("ChatGPT plan connection reset");
      },
      onTransport: (transport) => transports.push(transport),
    });
    const response = await gatewayFetch(
      "https://ai-gateway.invalid/openai/responses",
      { method: "POST", body: JSON.stringify({ model: QUALITY_MODEL }) },
    );
    expect(response.status).toBe(502);
    expect(await response.text()).toMatch(/connection reset/);
    expect(transports).toEqual(["chatgpt"]);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    {
      modelId: STANDARD_MODEL,
      funding: "subscription" as const,
      expectedPath: "/openai/responses",
      expectedAlias: null,
    },
    {
      modelId: CHAT_PROVIDERS.anthropic.models.standard,
      funding: "subscriber_credit" as const,
      expectedPath: "/anthropic/v1/messages",
      expectedAlias: "subscriber-credit",
    },
    {
      modelId: CHAT_PROVIDERS["google-ai-studio"].models.standard,
      funding: "google_credit" as const,
      expectedPath: `/google-ai-studio/v1beta/models/${CHAT_PROVIDERS["google-ai-studio"].models.standard}:streamGenerateContent`,
      expectedAlias: "subscriber-credit",
    },
  ])(
    "enforces explicit $funding browser replay without paid fallback for $modelId",
    async ({ modelId, funding, expectedPath, expectedAlias }) => {
      const seen: Array<{
        path: string;
        funding: string | null;
        alias: string | null;
      }> = [];
      const beforePaidRequest = vi.fn(async () => {
        throw new Error("Paid inference forbidden in browser replay");
      });
      const models = createModels();
      for (const provider of cubbyAgentProviders({
        policy: { mode: "pinned", funding },
        beforeRequest: async ({ metered }) => {
          if (metered) await beforePaidRequest();
        },
        gateway: () =>
          gateway(async () => {
            throw new Error("No production gateway in replay");
          }),
        recorder: createContextRecorder(),
        testModel: {
          fetch: async (request) => {
            seen.push({
              path: new URL(request.url).pathname,
              funding: request.headers.get("x-cubby-inference-funding"),
              alias: request.headers.get("cf-aig-byok-alias"),
            });
            return funding === "subscription"
              ? Response.json(
                  { error: { code: "usage_limit_reached" } },
                  { status: 429 },
                )
              : Response.json(
                  {
                    error: {
                      message:
                        funding === "subscriber_credit"
                          ? "Your credit balance is too low"
                          : "Your prepayment credits are depleted.",
                    },
                  },
                  { status: funding === "subscriber_credit" ? 400 : 402 },
                );
          },
        },
      }))
        models.setProvider(provider);
      const selected = cubbyAgentModel(modelId);
      const model = models.getModel(selected.provider, selected.modelId);
      if (!model) throw new Error(`Missing ${modelId}`);
      const result = await models.completeSimple(
        model,
        {
          messages: [
            { role: "user", content: "Synthetic replay", timestamp: 0 },
          ],
        },
        { maxRetries: 0 },
      );
      expect(result.stopReason).toBe("error");
      expect(beforePaidRequest).not.toHaveBeenCalled();
      expect(seen).toEqual([
        { path: expectedPath, funding, alias: expectedAlias },
      ]);
      expect(chatAttemptOutcome(result)).toMatchObject({
        model: modelId,
        funding,
        refusal: { funding },
      });
    },
  );

  it("forwards modelTurn's AbortSignal into routedFetch so a pre-header abort cancels the underlying fetch immediately", async () => {
    const started = Promise.withResolvers<void>();
    let observedSignal: AbortSignal | undefined;
    let sendError: unknown;
    const turnAbort = new AbortController();
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "direct" },
      gateway: () =>
        gateway(async (_provider, request) => {
          observedSignal = request.signal;
          started.resolve();
          return new Promise<Response>((_resolve, reject) => {
            request.signal?.addEventListener(
              "abort",
              () =>
                reject(
                  request.signal?.reason instanceof Error
                    ? request.signal.reason
                    : new Error("aborted"),
                ),
              { once: true },
            );
          });
        }),
      recorder: createContextRecorder(),
      modelTurn: async (_request, send, callerSignal) => {
        expect(callerSignal.aborted).toBe(false);
        try {
          return await send(turnAbort.signal);
        } catch (error) {
          sendError = error;
          throw error;
        }
      },
    }))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error("Missing test model");

    const pending = models.complete(model, { messages: [] }, { maxRetries: 0 });
    await started.promise;
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    const timeoutReason = new Error("first-byte timeout before headers");
    turnAbort.abort(timeoutReason);

    const result = await pending;
    expect(observedSignal?.aborted).toBe(true);
    expect(observedSignal?.reason).toBe(timeoutReason);
    expect(sendError).toBe(timeoutReason);
    expect(result.stopReason).toBe("error");
  });

  it("combines wire.signal and modelTurn's AbortSignal so a caller abort also cancels the underlying fetch", async () => {
    const started = Promise.withResolvers<void>();
    let observedSignal: AbortSignal | undefined;
    const turnAbort = new AbortController();
    const callerAbort = new AbortController();
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      policy: { mode: "direct" },
      gateway: () =>
        gateway(async (_provider, request) => {
          observedSignal = request.signal;
          started.resolve();
          return new Promise<Response>((_resolve, reject) => {
            request.signal?.addEventListener(
              "abort",
              () =>
                reject(
                  request.signal?.reason instanceof Error
                    ? request.signal.reason
                    : new Error("aborted"),
                ),
              { once: true },
            );
          });
        }),
      recorder: createContextRecorder(),
      modelTurn: async (_request, send) => send(turnAbort.signal),
    }))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error("Missing test model");

    const pending = models.complete(
      model,
      { messages: [] },
      { maxRetries: 0, signal: callerAbort.signal },
    );
    await started.promise;
    expect(observedSignal?.aborted).toBe(false);
    expect(turnAbort.signal.aborted).toBe(false);

    callerAbort.abort(new Error("caller cancelled"));
    const result = await pending;
    expect(observedSignal?.aborted).toBe(true);
    expect(result.stopReason).toBe("aborted");
  });
});
