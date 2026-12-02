import { AdmissionDatabaseFault } from "@cubby/schemas/purchase-agent-services";
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it, vi } from "vitest";

import { createContextRecorder } from "./context-breakdown";
import {
  cubbyAgentModel,
  createCubbyGatewayFetch,
  cubbyAgentProviders,
  withSequentialToolCalls,
  withWorkItemCaching,
} from "./cubby-ai-provider";
import type { AgentGateway } from "./environment";

const gateway = (run: AgentGateway["run"]): AgentGateway => ({
  id: "cubby",
  environment: "production",
  run,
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
        fundingFallback: true,
        fixedModel: "openai-responses",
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
      const selected = cubbyAgentModel("gpt-6.1-terra", "openai-responses");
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
          body: expect.objectContaining({ model: "gpt-6.1-sol", input: [] }),
          credit: null,
        },
      ]);
    },
  );

  // Merely having a live/scripted peer must not disable production funding.
  it("retains credit-first fallback for an ordinary coupled peer", async () => {
    const requests: Array<{ path: string; credit: string | null }> = [];
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      fundingFallback: true,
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
    const selected = cubbyAgentModel("gpt-6.1-sol");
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
  // The agent adapter must forward both opt-in and admission; otherwise a
  // disconnected research Run waits despite its existing paid allowance.
  it("forwards durable admission for budgeted disconnected research", async () => {
    const events: string[] = [];
    const send = createCubbyGatewayFetch("openai", {
      gateway: () =>
        gateway(async () => {
          events.push("transmit");
          return completedResponse();
        }),
      subscriptionRequired: true,
      subscriptionFallback: "budgeted",
      subscription: async () => null,
      beforePaidRequest: async (request) => {
        expect(await request.query()).toEqual({
          model: "gpt-6.1-sol",
          input: [],
        });
        events.push("admitted");
      },
      onTransport: (transport) => events.push(transport),
    });
    expect(
      (
        await send("https://ai-gateway.invalid/openai/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-6.1-sol", input: [] }),
        })
      ).ok,
    ).toBe(true);
    expect(events).toEqual(["admitted", "gateway", "transmit"]);
  });

  // Regression: a household AI budget stop threw inside fetch, so the provider
  // SDK reported "Connection error." and pi retried it as a network fault.
  it("reports an admission refusal's own reason to the coordinator", async () => {
    const run = vi.fn(async () => completedResponse());
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      gateway: () => gateway(run),
      recorder: createContextRecorder(),
      subscription: async () => null,
      subscriptionRequired: true,
      subscriptionFallback: "budgeted",
      beforePaidRequest: async () => {
        throw new Error("AI budget reached: synthetic window");
      },
    }))
      models.setProvider(provider);
    const selected = cubbyAgentModel("gpt-6.1-sol");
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
      subscriptionRequired: true,
      subscriptionFallback: "budgeted",
      beforePaidRequest: async () => {
        throw new AdmissionDatabaseFault("Failed query: select 1", {
          cause: new Error("timeout"),
        });
      },
    })("https://api.openai.com/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6-sol", input: [] }),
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
      subscriptionRequired: true,
    };
    const response = await createCubbyGatewayFetch("openai", options)(
      "https://api.openai.com/v1/responses",
      {
        method: "POST",
        body: JSON.stringify({ model: "gpt-6.1-sol", input: [] }),
      },
    );
    // The cause reaches the transcript instead of the SDK's "Connection error.",
    // as a final refusal: retrying cannot reconnect the plan.
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/Required ChatGPT subscription/);
    expect(run).not.toHaveBeenCalled();
  });

  // Subscription responses must not acquire API prices in the persisted pi
  // transcript, and a subsequent paid response must retain its API price.
  it("normalizes subscription costs before forwarding terminal events", async () => {
    const response = () =>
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
        { headers: { "content-type": "text/event-stream" } },
      );
    let subscribed = true;
    const models = createModels();
    for (const provider of cubbyAgentProviders({
      gateway: () => gateway(async () => response()),
      recorder: createContextRecorder(),
      subscription: async (_body, options) => {
        if (!subscribed) return null;
        options?.onSelected?.();
        return response();
      },
    }))
      models.setProvider(provider);
    const model = models.getModel("openai", "gpt-6.1-sol");
    if (!model) throw new Error("Missing test model");
    const stream = models.stream(model, { messages: [] });
    let terminalCost: number | undefined;
    for await (const event of stream) {
      if (event.type === "done") terminalCost = event.message.usage.cost.total;
    }
    expect(terminalCost).toBe(0);
    expect((await stream.result()).usage.cost.total).toBe(0);
    subscribed = false;
    const paid = await models.complete(model, { messages: [] });
    expect(paid.usage.cost.total).toBeGreaterThan(0);
  });

  // Selecting the plan precedes quota refusal. Marking pi unbilled at that
  // selection would incorrectly erase the final paid fallback's catalog cost.
  it.each(["http429", "pre-output-stream"] as const)(
    "keeps paid fallback costs after a selected subscription refuses quota through %s",
    async (protocol) => {
      const transports: string[] = [];
      const admitted = vi.fn(async () => {});
      const run = vi.fn(async () =>
        completedResponse({ "cf-aig-log-id": "synthetic-paid-log" }),
      );
      const models = createModels();
      for (const provider of cubbyAgentProviders({
        gateway: () => gateway(run),
        recorder: createContextRecorder(),
        subscriptionRequired: true,
        subscriptionFallback: "budgeted",
        beforePaidRequest: admitted,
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
      const model = models.getModel("openai", "gpt-6.1-sol");
      if (!model) throw new Error("Missing test model");
      const stream = models.stream(model, { messages: [] });
      let terminalCost: number | undefined;
      for await (const event of stream)
        if (event.type === "done")
          terminalCost = event.message.usage.cost.total;
      expect(terminalCost).toBeGreaterThan(0);
      expect((await stream.result()).usage.cost.total).toBeGreaterThan(0);
      expect(transports).toEqual(["chatgpt", "gateway"]);
      expect(admitted).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
    },
  );
  // A gateway cache HIT is not billed, but it still rode the gateway and its
  // log id is the usage row's correlation handle.
  it("zeroes a cached generation's cost, keeps gateway transport, and reports the log id", async () => {
    const transports: string[] = [];
    const observed: unknown[] = [];
    const models = createModels();
    for (const provider of cubbyAgentProviders({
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
    const model = models.getModel("openai", "gpt-6.1-sol");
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
      gateway: () =>
        gateway(async () => {
          throw new Error("Unexpected paid gateway call");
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
    const model = models.getModel("openai", "gpt-6.1-sol");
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
      { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) },
    );
    expect(response.status).toBe(502);
    expect(await response.text()).toMatch(/connection reset/);
    expect(transports).toEqual(["chatgpt"]);
    expect(run).not.toHaveBeenCalled();
  });

  it("reports gateway when the household has no plan connection", async () => {
    const run = vi.fn(async () => new Response("stream"));
    const transports: string[] = [];
    const gatewayFetch = createCubbyGatewayFetch("openai", {
      gateway: () => gateway(run),
      subscription: async () => null,
      onTransport: (transport) => transports.push(transport),
    });
    await gatewayFetch("https://ai-gateway.invalid/openai/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6.1-sol" }),
    });
    expect(transports).toEqual(["gateway"]);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    {
      route: "openai" as const,
      url: "https://ai-gateway.invalid/openai/responses?beta=true",
      model: "gpt-6.1-sol",
      endpoint: "responses?beta=true",
    },
    {
      route: "anthropic" as const,
      url: "https://ai-gateway.invalid/anthropic/v1/messages",
      model: "claude-sonnet-5-5",
      endpoint: "v1/messages",
    },
  ])("routes $route through the Cubby Universal Gateway", async (test) => {
    const expected = new Response("stream", { status: 200 });
    const run = vi.fn(async () => expected);
    const gatewayFetch = createCubbyGatewayFetch(test.route, {
      gateway: () => gateway(run),
    });

    const response = await gatewayFetch(test.url, {
      method: "POST",
      headers: {
        authorization: "Bearer placeholder",
        "content-length": "42",
        "content-type": "application/json",
        "x-api-key": "placeholder",
      },
      body: JSON.stringify({ model: test.model, stream: true }),
    });

    expect(response).toBe(expected);
    expect(run).toHaveBeenCalledWith(
      {
        provider: test.route,
        endpoint: test.endpoint,
        headers: { "content-type": "application/json" },
        query: { model: test.model, stream: true },
      },
      {
        gateway: {
          id: "cubby",
          skipCache: true,
          collectPayload: false,
          // Regression: the run id and a jobKind duplicating the feature
          // once rode here; the Run's usage rows keep its attribution.
          metadata: {
            environment: "production",
            feature: "purchase_import_agent",
            operation: "agent.generation",
          },
        },
        signal: undefined,
      },
    );
  });
});

// pi ends a run on a terminating tool only when it is the round's sole call;
// a batched pending browser command would otherwise keep the run going.
describe("withSequentialToolCalls", () => {
  const tools = [{ type: "function", name: "issue_browser_command" }];

  it("disables parallel calls on Responses and Messages requests with tools", () => {
    expect(withSequentialToolCalls("openai", { tools })).toEqual({
      tools,
      parallel_tool_calls: false,
    });
    const additional = [{ type: "additional_tools", tools }];
    expect(withSequentialToolCalls("openai", { input: additional })).toEqual({
      input: additional,
      parallel_tool_calls: false,
    });
    const discovered = [{ type: "tool_search_output", tools }];
    expect(withSequentialToolCalls("openai", { input: discovered })).toEqual({
      input: discovered,
      parallel_tool_calls: false,
    });
    expect(
      withSequentialToolCalls("anthropic", {
        tools,
        tool_choice: { type: "any" },
      }),
    ).toEqual({
      tools,
      tool_choice: { type: "any", disable_parallel_tool_use: true },
    });
  });

  it("leaves tool-less requests such as compaction summaries unchanged", () => {
    const body = { input: [] };
    expect(withSequentialToolCalls("openai", body)).toBe(body);
  });
});

// Failures: each Email's request re-wrote the kickoff and every kept message
// after the system/tools prefix at cache-write price ($5/M vs $0.20/M read),
// because the only conversation breakpoint sat on the latest user message,
// which trimming replaces every Email; the plan/Sol rung never reused a cache.
describe("withWorkItemCaching", () => {
  const claimCall = (id: string) => ({
    role: "assistant",
    content: [
      { type: "tool_use", id, name: "claim_next_import_work", input: {} },
    ],
  });
  const result = (id: string) => ({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content: "claimed" }],
  });
  const cache = { type: "ephemeral" };
  const body = {
    system: [{ type: "text", text: "Instructions", cache_control: cache }],
    tools: [{ name: "claim_next_import_work", cache_control: cache }],
    messages: [
      { role: "user", content: "Import the Run's Emails." },
      claimCall("c2"),
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "c2",
            content: "read",
            cache_control: cache,
          },
        ],
      },
    ],
  };

  it("marks the end of the kept prefix before the latest claim", () => {
    const out = withWorkItemCaching(
      "anthropic",
      body,
      undefined,
    ) as typeof body;
    expect(out.messages[0]).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "Import the Run's Emails.",
          cache_control: cache,
        },
      ],
    });
    expect(body.messages[0]).toEqual({
      role: "user",
      content: "Import the Run's Emails.",
    });
  });

  it("never exceeds Anthropic's four breakpoints or marks twice", () => {
    const full = {
      ...body,
      system: [
        ...body.system,
        { type: "text", text: "More", cache_control: cache },
      ],
    };
    expect(withWorkItemCaching("anthropic", full, undefined)).toBe(full);
    const noClaim = {
      ...body,
      messages: [{ role: "user", content: "Import." }, result("c1")],
    };
    expect(withWorkItemCaching("anthropic", noClaim, undefined)).toBe(noClaim);
  });

  it("keys OpenAI prompt caching to the Run", () => {
    expect(
      withWorkItemCaching(
        "openai",
        { model: "gpt-6.1-sol", input: [] },
        "run-a",
      ),
    ).toEqual({ model: "gpt-6.1-sol", input: [], prompt_cache_key: "run-a" });
    expect(
      withWorkItemCaching(
        "openai",
        { model: "gpt-6.1-sol", input: [] },
        undefined,
      ),
    ).toEqual({ model: "gpt-6.1-sol", input: [] });
  });
});
