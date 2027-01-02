import { isCreditFunding } from "@cubby/schemas/values/ai/funding";
import {
  CHAT_PROVIDERS,
  FAST_MODEL,
  QUALITY_MODEL,
  RETIRED_FAST_VISION_DECISION_MODEL,
  STANDARD_MODEL,
  TYPESAFE_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { createModels, type Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { creditRefusedResponse } from "./gateway-request";
import {
  chatAttemptOutcome,
  type ChatAttemptOutcome,
  type ChatRoutingPolicy,
  cubbyPiClassifierProviders,
  cubbyPiProviders,
  piTokenUsage,
} from "./pi-providers";

const responsesBody = z.object({
  input: z.array(z.looseObject({ content: z.unknown().optional() })),
});

// A rejected generation may contain partial tool calls. Never publish those
// before choosing a successful funding attempt, or the fallback can repeat writes.
it("restarts a credit-refused generation on the subscription with its actual model", async () => {
  const attempts: string[] = [];
  const models = createModels();
  for (const provider of cubbyPiProviders(
    (route, _unbilled, funding) => async () => {
      attempts.push(`${route}:${funding}`);
      if (funding === "openai_credit")
        return Response.json(
          { error: { code: "credit_balance_exhausted" } },
          { status: 429 },
        );
      if (funding === "subscriber_credit")
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              message:
                "Your credit balance is too low to access the Anthropic API.",
            },
          },
          { status: 400 },
        );
      return new Response(
        `data: ${JSON.stringify({ type: "response.completed", response: { id: "synthetic-response", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    { policy: { mode: "tier" } },
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", QUALITY_MODEL);
  if (!model) throw new Error("Missing Sol");
  const response = await models.completeSimple(
    model,
    { messages: [] },
    { maxTokens: 512 },
  );
  expect(response.errorMessage).toBeUndefined();
  expect(response.model).toBe(QUALITY_MODEL);
  expect(attempts).toEqual([
    "openai:openai_credit",
    "anthropic:subscriber_credit",
    "openai:subscription",
  ]);
});

it("advances past an OpenAI credit refusal that only carries the billing sentence", async () => {
  const attempts: string[] = [];
  const message =
    "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.";
  const models = createModels();
  for (const provider of cubbyPiProviders(
    (route, _unbilled, funding) => async () => {
      attempts.push(`${route}:${funding}`);
      if (funding === "openai_credit")
        return new Response(
          `data: ${JSON.stringify({
            type: "response.failed",
            response: { status: "failed", error: { message } },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      if (funding === "subscriber_credit")
        return Response.json(
          { error: { message: "Your credit balance is too low" } },
          { status: 400 },
        );
      return openAiCompleted();
    },
    { policy: { mode: "tier" } },
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", QUALITY_MODEL);
  if (!model) throw new Error("Missing Sol");
  const response = await models.completeSimple(
    model,
    { messages: [] },
    { maxTokens: 512 },
  );
  expect(response.errorMessage).toBeUndefined();
  expect(attempts).toEqual([
    "openai:openai_credit",
    "anthropic:subscriber_credit",
    "openai:subscription",
  ]);
});

// Regression: a Console-refused credit key was re-tried on every request. The
// egress Durable Object now answers for it; the ladder must treat that answer
// as the provider's own refusal and move to the plan.
it("advances past a credit attempt the egress object refuses from its recorded refusal", async () => {
  const attempts: string[] = [];
  const models = createModels();
  for (const provider of cubbyPiProviders(
    (route, _unbilled, funding) => async () => {
      attempts.push(`${route}:${funding}`);
      if (funding === "openai_credit")
        return Response.json(
          { error: { code: "credit_balance_exhausted" } },
          { status: 429 },
        );
      if (funding === "subscriber_credit")
        return creditRefusedResponse(
          {
            until: Date.parse("2099-11-01T00:00:00Z"),
            reason:
              '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2099-11-01 at 00:00 UTC."}}',
          },
          funding,
        );
      return new Response(
        `data: ${JSON.stringify({ type: "response.completed", response: { id: "synthetic-response", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    { policy: { mode: "tier" } },
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", QUALITY_MODEL);
  if (!model) throw new Error("Missing Sol");
  const response = await models.completeSimple(
    model,
    { messages: [] },
    { maxTokens: 512 },
  );
  expect(response.errorMessage).toBeUndefined();
  expect(response.model).toBe(QUALITY_MODEL);
  expect(attempts).toEqual([
    "openai:openai_credit",
    "anthropic:subscriber_credit",
    "openai:subscription",
  ]);
});

// Every source answers with its own route's model of the requested tier; a
// fast request must never be answered by a quality model.
describe("a ladder that keeps the requested tier on every source", () => {
  it.each([
    [FAST_MODEL, CHAT_PROVIDERS.anthropic.models.fast],
    [STANDARD_MODEL, CHAT_PROVIDERS.anthropic.models.standard],
    [QUALITY_MODEL, CHAT_PROVIDERS.anthropic.models.standard],
  ] as const)("funds %s as %s on Claude credit", async (requested, credit) => {
    const attempts: string[] = [];
    const local: boolean[] = [];
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (route, _unbilled, funding) => async (_input, init) => {
        const body = z
          .object({ model: z.string() })
          .parse(JSON.parse(String(init?.body)));
        attempts.push(`${route}:${funding}:${body.model}`);
        if (funding === "subscriber_credit")
          return creditRefusedResponse(
            {
              until: Date.parse("2099-11-01T00:00:00Z"),
              reason: "Synthetic refusal",
            },
            funding,
          );
        if (funding === "openai_credit")
          return Response.json(
            { error: { code: "credit_balance_exhausted" } },
            { status: 429 },
          );
        return openAiCompleted();
      },
      {
        policy: { mode: "tier" },
        onRefusedAttempt: async (_message, attempt) => {
          local.push(attempt.refusal?.local === true);
        },
      },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", requested);
    if (!model) throw new Error(`Missing ${requested}`);
    const response = await models.completeSimple(model, { messages: [] });
    expect(response.errorMessage).toBeUndefined();
    expect(response.model).toBe(requested);
    expect(attempts).toEqual([
      `openai:openai_credit:${requested}`,
      `anthropic:subscriber_credit:${credit}`,
      `openai:subscription:${requested}`,
    ]);
    // OpenAI's refusal made a provider call; Cubby's own recorded refusal did not.
    expect(local).toEqual([false, true]);
  });

  // A harness override measures the model it names: never a tier substitute,
  // and an Anthropic model outside the tier table still runs.
  it.each([
    [
      FAST_MODEL,
      { mode: "pinned", funding: () => "included" as const },
      [`openai:openai_credit:${FAST_MODEL}`],
    ],
    [
      CHAT_PROVIDERS.anthropic.models.standard,
      { mode: "pinned", funding: "included" },
      [
        `anthropic:subscriber_credit:${CHAT_PROVIDERS.anthropic.models.standard}`,
      ],
    ],
    [
      FAST_MODEL,
      { mode: "tier", funding: "subscription" },
      [`openai:subscription:${FAST_MODEL}`],
    ],
  ] as const satisfies readonly [
    string,
    ChatRoutingPolicy,
    readonly string[],
  ][])(
    "routes %s within its funding policy %o",
    async (requested, policy, sent) => {
      const attempts: string[] = [];
      const models = createModels();
      for (const provider of cubbyPiProviders(
        (route, _unbilled, funding) => async (_input, init) => {
          const body = z
            .object({ model: z.string() })
            .parse(JSON.parse(String(init?.body)));
          attempts.push(`${route}:${funding}:${body.model}`);
          return route === "anthropic"
            ? anthropicStream(anthropicDone)
            : openAiCompleted();
        },
        { policy },
      ))
        models.setProvider(provider);
      const route = requested.startsWith("claude") ? "anthropic" : "openai";
      const model = models.getModel(route, requested);
      if (!model) throw new Error(`Missing ${requested}`);
      const response = await models.completeSimple(model, { messages: [] });
      expect(response.errorMessage).toBeUndefined();
      expect(attempts).toEqual(sent);
    },
  );
});

it.each([
  {
    route: "openai",
    modelId: QUALITY_MODEL,
    fundingOrder: ["openai_credit", "subscription"],
  },
  {
    route: "anthropic",
    modelId: CHAT_PROVIDERS.anthropic.models.standard,
    fundingOrder: ["subscriber_credit"],
  },
  {
    route: "google-ai-studio",
    modelId: CHAT_PROVIDERS["google-ai-studio"].models.quality,
    fundingOrder: ["google_credit"],
  },
])(
  "keeps a pinned $route model on its own included funding sources",
  async ({ route, modelId, fundingOrder }) => {
    const attempts: string[] = [];
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (target, _unbilled, funding) => async () => {
        attempts.push(`${target}:${funding}`);
        if (isCreditFunding(funding))
          return creditRefusedResponse(
            {
              until: Date.parse("2099-11-01T00:00:00Z"),
              reason: "Synthetic refusal",
            },
            funding,
          );
        if (funding === "subscription")
          return Response.json(
            { error: { code: "usage_limit_reached" } },
            { status: 429 },
          );
        return target === "anthropic"
          ? anthropicStream(anthropicDone)
          : openAiCompleted();
      },
      { policy: { mode: "pinned" } },
    ))
      models.setProvider(provider);
    const model = models.getModel(route, modelId);
    if (!model) throw new Error(`Missing ${modelId}`);
    const result = await models.completeSimple(model, syntheticContext);
    expect(result.model).toBe(modelId);
    expect(result.errorMessage).toBeDefined();
    expect(chatAttemptOutcome(result)?.refusal).not.toBeNull();
    expect(attempts).toEqual(
      fundingOrder.map((funding) => `${route}:${funding}`),
    );
  },
);

/** The paid step answers on the plan's model through the gateway. */
const openAiCompleted = () =>
  new Response(
    `data: ${JSON.stringify({ type: "response.completed", response: { id: "synthetic-paid", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const syntheticAnthropicEvent = z.looseObject({ type: z.string() });
function anthropicStream(events: z.infer<typeof syntheticAnthropicEvent>[]) {
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const anthropicStart = {
  type: "message_start",
  message: {
    id: "synthetic-message",
    type: "message",
    role: "assistant",
    content: [],
    model: CHAT_PROVIDERS.anthropic.models.standard,
    stop_reason: null,
    usage: { input_tokens: 100, output_tokens: 0 },
  },
};
const anthropicDone = [
  anthropicStart,
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 10 },
  },
  { type: "message_stop" },
];

it("records subscriber-credit cost separately and skips later funding on success", async () => {
  const attempts: string[] = [];
  const models = createModels();
  for (const provider of cubbyPiProviders(
    (_route, _unbilled, funding) => async () => {
      attempts.push(String(funding));
      if (funding === "openai_credit")
        return Response.json(
          { error: { code: "credit_balance_exhausted" } },
          { status: 429 },
        );
      return anthropicStream(anthropicDone);
    },
    { policy: { mode: "tier" } },
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", QUALITY_MODEL);
  if (!model) throw new Error("Missing Sol");
  const response = await models.completeSimple(model, { messages: [] });
  expect(response.errorMessage).toBeUndefined();
  expect(attempts).toEqual(["openai_credit", "subscriber_credit"]);
  expect(piTokenUsage(response)).toMatchObject({
    chargedCost: 0,
    costEvidence: { billingReason: "subscriber_credit" },
  });
  expect(piTokenUsage(response).standardCost).toBeGreaterThan(0);
});

const syntheticContext: Context = {
  messages: [{ role: "user", content: "Synthetic request", timestamp: 0 }],
};
const geminiDepleted = () =>
  Response.json(
    { error: { code: 402, message: "Your prepayment credits are depleted." } },
    { status: 402 },
  );

it.each([
  [FAST_MODEL, CHAT_PROVIDERS["google-ai-studio"].models.fast],
  [STANDARD_MODEL, CHAT_PROVIDERS["google-ai-studio"].models.standard],
  [QUALITY_MODEL, CHAT_PROVIDERS["google-ai-studio"].models.quality],
])(
  "answers %s with %s after the ChatGPT plan refuses",
  async (requested, gemini) => {
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (_route, _unbilled, funding) => async (input) => {
        if (funding === "openai_credit")
          return Response.json(
            { error: { code: "credit_balance_exhausted" } },
            { status: 429 },
          );
        if (funding === "subscriber_credit")
          return Response.json(
            { error: { message: "Your credit balance is too low" } },
            { status: 400 },
          );
        if (funding === "subscription")
          return Response.json(
            { error: { code: "subscription_unavailable" } },
            { status: 429 },
          );
        expect(funding).toBe("google_credit");
        expect(String(input)).toContain(
          `/google-ai-studio/v1beta/models/${gemini}:streamGenerateContent`,
        );
        const chunk = {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { functionCall: { name: "first", args: {} } },
                  { functionCall: { name: "second", args: {} } },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 10,
            totalTokenCount: 110,
          },
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
      { policy: { mode: "tier", singleToolCall: true } },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", requested);
    if (!model) throw new Error(`Missing ${requested}`);
    const stream = models.streamSimple(model, syntheticContext);
    const tools: string[] = [];
    for await (const event of stream)
      if (event.type === "toolcall_end") tools.push(event.toolCall.name);
    const answer = await stream.result();
    expect(answer.errorMessage).toBeUndefined();
    expect(answer.model).toBe(gemini);
    expect(tools).toEqual(["first"]);
    expect(answer.content).toMatchObject([{ type: "toolCall", name: "first" }]);
    expect(piTokenUsage(answer)).toMatchObject({
      inputTokens: 100,
      chargedCost: 0,
      costEvidence: { billingReason: "subscriber_credit" },
    });
  },
);

it("discards a partial tool call before falling through both included funding routes", async () => {
  const attempts: string[] = [];
  const refused: string[] = [];
  const models = createModels();
  for (const provider of cubbyPiProviders(
    (_route, _unbilled, funding) => async () => {
      attempts.push(String(funding));
      if (funding === "openai_credit")
        return Response.json(
          { error: { code: "credit_balance_exhausted" } },
          { status: 429 },
        );
      if (funding === "subscriber_credit")
        return anthropicStream([
          anthropicStart,
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "synthetic-call",
              name: "save",
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: '{"value":"partial"}',
            },
          },
          {
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "enforced_spend_limit_reached",
            },
          },
        ]);
      if (funding === "subscription")
        return Response.json(
          { error: { code: "usage_limit_reached" } },
          { status: 429 },
        );
      return new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "ok" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 50,
            candidatesTokenCount: 5,
            totalTokenCount: 55,
          },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    {
      policy: { mode: "tier" },
      onRefusedAttempt: async (message) => {
        refused.push(message.model);
      },
    },
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", QUALITY_MODEL);
  if (!model) throw new Error("Missing Sol");
  const stream = models.streamSimple(model, syntheticContext);
  const emitted: string[] = [];
  for await (const event of stream) emitted.push(event.type);
  const result = await stream.result();
  expect(result.errorMessage).toBeUndefined();
  expect(attempts).toEqual([
    "openai_credit",
    "subscriber_credit",
    "subscription",
    "google_credit",
  ]);
  expect(refused).toEqual([
    QUALITY_MODEL,
    CHAT_PROVIDERS.anthropic.models.standard,
    QUALITY_MODEL,
  ]);
  expect(emitted).not.toContain("toolcall_start");
  expect(piTokenUsage(result).costEvidence?.billingReason).toBe(
    "subscriber_credit",
  );
});

it.each(["error", "response.failed", "named_error"])(
  "restarts on a late subscription %s quota refusal",
  async (type) => {
    const attempts: string[] = [];
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (_route, _unbilled, funding) => async () => {
        attempts.push(String(funding));
        if (funding === "openai_credit")
          return Response.json(
            { error: { code: "credit_balance_exhausted" } },
            { status: 429 },
          );
        if (funding === "subscriber_credit")
          return Response.json(
            { error: { message: "Your credit balance is too low" } },
            { status: 400 },
          );
        if (funding === "subscription") {
          if (type === "named_error")
            return new Response(
              `event: error\ndata: ${JSON.stringify({
                message:
                  "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.",
                type: "invalid_request_error",
                param: null,
                code: "subscription_sharing_usage_limit_exceeded",
              })}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            );
          const error = {
            code: "usage_limit_reached",
            message: "Synthetic quota",
          };
          const event =
            type === "error"
              ? { type, ...error }
              : { type, response: { error } };
          return new Response(`data: ${JSON.stringify(event)}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "ok" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 50,
              candidatesTokenCount: 5,
              totalTokenCount: 55,
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
      { policy: { mode: "tier" } },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error("Missing Sol");
    const response = await models.completeSimple(model, syntheticContext);
    expect(response.errorMessage).toBeUndefined();
    expect(attempts).toEqual([
      "openai_credit",
      "subscriber_credit",
      "subscription",
      "google_credit",
    ]);
  },
);

it.each([
  { status: 400, body: { error: { code: "invalid_value" } } },
  {
    status: 401,
    body: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
  },
  { status: 429, body: { error: { message: "Synthetic transport throttle" } } },
])(
  "does not advance from a $status plan error without an eligible refusal",
  async ({ status, body }) => {
    const attempts: string[] = [];
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (_route, _unbilled, funding) => async () => {
        attempts.push(String(funding));
        if (funding === "openai_credit")
          return Response.json(
            { error: { code: "credit_balance_exhausted" } },
            { status: 429 },
          );
        if (funding === "subscriber_credit")
          return Response.json(
            { error: { message: "Your credit balance is too low" } },
            { status: 400 },
          );
        return Response.json(body, { status });
      },
      { policy: { mode: "tier" } },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", FAST_MODEL);
    if (!model) throw new Error("Missing Luna");
    const result = await models.completeSimple(model, syntheticContext);
    expect(result.stopReason).toBe("error");
    expect(attempts).toEqual([
      "openai_credit",
      "subscriber_credit",
      "subscription",
    ]);
  },
);

// A request the plan cannot carry is a funding refusal, not a model error.
it("advances past an unsupported plan request to Google credit and stops when every included source refuses", async () => {
  const attempts: string[] = [];
  const models = createModels();
  for (const provider of cubbyPiProviders(
    (_route, _unbilled, funding) => async () => {
      attempts.push(String(funding));
      if (funding === "openai_credit")
        return Response.json(
          { error: { code: "credit_balance_exhausted" } },
          { status: 429 },
        );
      if (funding === "subscriber_credit")
        return Response.json(
          { error: { message: "Your credit balance is too low" } },
          { status: 400 },
        );
      if (funding === "subscription")
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              param: "input",
              code: "subscription_sharing_unsupported_capability",
            },
          },
          { status: 400 },
        );
      return geminiDepleted();
    },
    { policy: { mode: "tier" } },
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", FAST_MODEL);
  if (!model) throw new Error("Missing Luna");
  const response = await models.completeSimple(model, syntheticContext);
  expect(attempts).toEqual([
    "openai_credit",
    "subscriber_credit",
    "subscription",
    "google_credit",
  ]);
  expect(response.model).toBe(CHAT_PROVIDERS["google-ai-studio"].models.fast);
  expect(response.errorMessage).toBeDefined();
  expect(chatAttemptOutcome(response)?.refusal).toMatchObject({
    funding: "google_credit",
    kind: "credit_exhausted",
  });
});

it("sends PDF user content and nested tool results as Anthropic documents", async () => {
  let body = "";
  const models = createModels();
  for (const provider of cubbyPiProviders(() => async (_input, init) => {
    body = String(init?.body);
    return anthropicStream(anthropicDone);
  }))
    models.setProvider(provider);
  const model = models.getModel(
    "anthropic",
    CHAT_PROVIDERS.anthropic.models.standard,
  );
  if (!model) throw new Error("Missing Sonnet");
  const pdf = {
    type: "image",
    data: "JVBERi0=",
    mimeType: "application/pdf",
  } as const;
  await models.completeSimple(model, {
    tools: [
      {
        name: "attachment",
        description: "Read a synthetic attachment",
        parameters: { type: "object", properties: {} },
      },
    ],
    messages: [
      { role: "user", content: [pdf], timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "synthetic-tool",
            name: "attachment",
            arguments: {},
          },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        timestamp: 2,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      {
        role: "toolResult",
        toolCallId: "synthetic-tool",
        toolName: "attachment",
        content: [pdf],
        isError: false,
        timestamp: 3,
      },
    ],
  });
  const sent = JSON.parse(body);
  expect(sent.messages[0].content[0]).toMatchObject({
    type: "document",
    source: { media_type: "application/pdf" },
  });
  expect(body).not.toContain('"type":"image"');
  const result = sent.messages
    .flatMap((message: { content: { type: string }[] }) => message.content)
    .find((block: { type: string }) => block.type === "tool_result");
  expect(result.content).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: "document" })]),
  );
});

// Structured runs force their respond tool on OpenAI; Claude's thinking models
// reject a forced tool_choice (400), so the credit attempt asks with "auto".
it("relaxes a forced tool call to auto on the credit attempt", async () => {
  let body: unknown;
  const models = createModels();
  for (const provider of cubbyPiProviders(
    (_route, _unbilled, funding) => async (_input, init) => {
      if (funding === "openai_credit")
        return Response.json(
          { error: { code: "credit_balance_exhausted" } },
          { status: 429 },
        );
      body = JSON.parse(String(init?.body));
      return new Response("synthetic stop", { status: 401 });
    },
    { policy: { mode: "tier", funding: "included" } },
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", FAST_MODEL);
  if (!model) throw new Error("Missing Luna");
  await models.complete(
    model,
    {
      messages: [],
      tools: [
        {
          name: "respond",
          description: "Synthetic respond tool",
          parameters: { type: "object", properties: {} },
        },
      ],
    },
    {
      maxTokens: 512,
      structured: { toolName: "respond", effort: "medium" },
    },
  );
  expect(body).toMatchObject({
    model: CHAT_PROVIDERS.anthropic.models.fast,
    tool_choice: { type: "auto" },
    max_tokens: 512,
    thinking: { type: "adaptive" },
    messages: expect.arrayContaining([
      expect.objectContaining({
        role: "system",
        output_config: { effort: "medium" },
      }),
    ]),
  });
});

describe("cubbyPiProviders OpenAI route", () => {
  // pi-ai's only binary content is an image, so a PDF receipt would reach
  // the Responses API as `input_image` with a PDF data URL, which it rejects;
  // a PDF must be an `input_file`.
  it("sends a PDF as an input file and leaves images as images", async () => {
    let body: unknown;
    const models = createModels();
    for (const provider of cubbyPiProviders(() => async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return new Response("synthetic refusal", { status: 400 });
    }))
      models.setProvider(provider);
    const model = models.getModel("openai", FAST_MODEL);
    if (!model) throw new Error(`${FAST_MODEL} is not declared`);
    await models.complete(model, {
      messages: [
        {
          role: "user",
          content: [
            { type: "image", data: "JVBERi0=", mimeType: "application/pdf" },
            { type: "image", data: "iVBORw0=", mimeType: "image/png" },
            { type: "text", text: "Extract this synthetic receipt." },
          ],
          timestamp: Date.now(),
        },
      ],
    });
    const content = responsesBody
      .parse(body)
      .input.flatMap((item) =>
        Array.isArray(item.content) ? item.content : [],
      );
    expect(content).toContainEqual({
      type: "input_file",
      filename: "evidence.pdf",
      file_data: "data:application/pdf;base64,JVBERi0=",
    });
    expect(content).toContainEqual(
      expect.objectContaining({
        type: "input_image",
        image_url: "data:image/png;base64,iVBORw0=",
      }),
    );
    expect(JSON.stringify(content)).not.toContain(
      '"image_url":"data:application/pdf',
    );
  });
});

// A gateway cache HIT replays a stored answer the gateway does not bill, so
// charged cost stays zero while its comparison price and evidence survive.
describe("cubbyPiProviders cost normalization", () => {
  const completed = (headers: Record<string, string>) =>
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

  async function costFor(headers: Record<string, string>) {
    const models = createModels();
    for (const provider of cubbyPiProviders(
      () => async () => completed(headers),
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error(`${QUALITY_MODEL} is not declared`);
    const message = await models.complete(model, { messages: [] });
    return {
      cost: message.usage.cost.total,
      standardCost: piTokenUsage(message).standardCost,
      input: message.usage.input,
    };
  }

  it("zeroes a gateway cache hit's cost but keeps its token evidence", async () => {
    expect(await costFor({ "cf-aig-cache-status": "HIT" })).toMatchObject({
      cost: 0,
      input: 100,
    });
    expect(
      (await costFor({ "cf-aig-cache-status": "HIT" })).standardCost,
    ).toBeGreaterThan(0);
  });

  it("records standard catalog comparison on a direct credit cache miss with zero charged cost", async () => {
    const result = await costFor({ "cf-aig-cache-status": "MISS" });
    expect(result.cost).toBe(0);
    expect(result.standardCost).toBeGreaterThan(0);
  });
});

// An upstream failure can leave pi's initialized zero counts without a usage
// report. These are unknown, while a failed validation can retain billed tokens.
it("keeps failed calls without reported tokens unknown", () => {
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
  };
  expect(piTokenUsage({ stopReason: "error", usage })).toMatchObject({
    inputTokens: null,
    outputTokens: null,
  });
  expect(
    piTokenUsage({
      stopReason: "error",
      usage: { ...usage, input: 100, totalTokens: 100 },
    }),
  ).toMatchObject({ inputTokens: 100, outputTokens: 0 });
  expect(piTokenUsage({ stopReason: "stop", usage })).toMatchObject({
    inputTokens: 0,
    outputTokens: 0,
  });
});

// Incomplete output can contain plausible tool calls. Agent callers must never
// treat truncation as a successful turn; Rust's separate folding path retains it.
it("rejects an incomplete Responses turn before handing tools to the coordinator", async () => {
  const models = createModels();
  for (const provider of cubbyPiProviders(
    () => async () =>
      new Response(
        `data: ${JSON.stringify({
          type: "response.incomplete",
          response: {
            id: "synthetic-incomplete",
            status: "incomplete",
            output: [],
            incomplete_details: { reason: "max_output_tokens" },
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
          },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
  ))
    models.setProvider(provider);
  const model = models.getModel("openai", QUALITY_MODEL);
  if (!model) throw new Error("Missing Sol");
  const stream = models.streamSimple(model, { messages: [] });
  const terminal: string[] = [];
  for await (const event of stream)
    if (event.type === "done" || event.type === "error")
      terminal.push(event.type);
  expect(terminal).toEqual(["error"]);
  expect(await stream.result()).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("incomplete"),
    usage: { output: 1 },
  });
});

describe("cubbyPiClassifierProviders", () => {
  it("exposes Workers AI and OpenAI Decisions classifiers and zeroes cost on gateway cache HIT", async () => {
    const requests: { route: string; url: string; body: unknown }[] = [];
    const models = createModels();
    for (const provider of cubbyPiClassifierProviders(
      (route) => async (input, init) => {
        requests.push({
          route,
          url: String(input),
          body: JSON.parse(String(init?.body)),
        });
        if (route === "openai") {
          return Response.json(
            {
              answers: [
                {
                  name: "selection",
                  type: "choice",
                  choice: "c0",
                  confidence: 0.9,
                  probabilities: [
                    { value: "c0", probability: 0.9 },
                    { value: "none", probability: 0.1 },
                  ],
                },
              ],
              usage: { input_tokens: 1_000, output_tokens: 0 },
            },
            { headers: { "cf-aig-cache-status": "HIT" } },
          );
        }
        return Response.json({
          success: true,
          result: {
            state: "Completed",
            result: {
              answers: {
                selection: {
                  type: "choice",
                  choice: "c0",
                  confidence: 0.85,
                  probabilities: { c0: 0.85, none: 0.15 },
                },
              },
              usage: { input_tokens: 1_000, output_tokens: 0 },
            },
          },
        });
      },
    ))
      models.setProvider(provider);

    const context = {
      state: { state: "synthetic item" },
      questions: {
        selection: {
          type: "choice" as const,
          instructions: "Pick one.",
          criteria: { c0: "red", none: "None" },
        },
      },
    };
    const jev = models.getModelOfType(
      "classifier",
      "workers-ai",
      TYPESAFE_DECISION_MODEL,
    );
    const clef = models.getModelOfType(
      "classifier",
      "workers-ai",
      VISION_DECISION_MODEL,
    );
    const clefFlash = models.getModelOfType(
      "classifier",
      "workers-ai",
      RETIRED_FAST_VISION_DECISION_MODEL,
    );
    const luna = models.getModelOfType("classifier", "openai", FAST_MODEL);
    expect(jev).toBeDefined();
    expect(clef).toBeDefined();
    expect(clefFlash).toBeDefined();
    expect(luna).toBeDefined();
    if (!jev || !luna) return;

    const jevResult = await models.classify(jev, context, { maxRetries: 0 });
    expect(jevResult.stopReason).toBe("stop");
    expect(jevResult.answers.selection).toMatchObject({
      type: "choice",
      choice: "c0",
    });
    expect(piTokenUsage(jevResult)).toMatchObject({
      inputTokens: 1_000,
      outputTokens: 0,
      costEvidence: { standard: { pricingSource: "pi_sdk" } },
    });
    expect(piTokenUsage(jevResult).chargedCost).toBeGreaterThan(0);

    const lunaResult = await models.classify(luna, context, { maxRetries: 0 });
    expect(lunaResult.stopReason).toBe("stop");
    expect(lunaResult.answers.selection).toMatchObject({
      type: "choice",
      choice: "c0",
      probabilities: { c0: 0.9, none: 0.1 },
    });
    expect(piTokenUsage(lunaResult)).toMatchObject({
      inputTokens: 1_000,
      outputTokens: 0,
      chargedCost: 0,
    });
    expect(piTokenUsage(lunaResult).standardCost).toBeGreaterThan(0);

    expect(requests.map(({ route, url }) => [route, url])).toEqual([
      ["workers-ai", "https://ai-gateway.invalid/workers-ai/run"],
      ["openai", "https://ai-gateway.invalid/openai/decisions"],
    ]);
  });
});

describe("typed ChatAttemptOutcome and direct routing", () => {
  it.each([
    {
      label: "HTTP 500 with credit quota prose",
      status: 500,
      body: JSON.stringify({
        error: {
          code: "credit_balance_exhausted",
          message: "You have no credits remaining.",
        },
      }),
    },
    {
      label: "HTTP 401 with plan quota prose",
      status: 401,
      body: JSON.stringify({
        error: {
          code: "subscription_sharing_usage_limit_exceeded",
          message: "Usage limit reached",
        },
      }),
    },
  ])(
    "records an explicit non-refusal outcome for $label without advancing or reclassifying SDK text",
    async ({ status, body }) => {
      const seen: string[] = [];
      const models = createModels();
      for (const provider of cubbyPiProviders(
        (route, _unbilled, funding) => async () => {
          seen.push(`${route}:${funding}`);
          return new Response(body, {
            status,
            headers: { "content-type": "application/json" },
          });
        },
        { policy: { mode: "tier" } },
      ))
        models.setProvider(provider);
      const model = models.getModel("openai", FAST_MODEL);
      if (!model) throw new Error("Missing Luna");
      const result = await models.completeSimple(model, syntheticContext);
      expect(result.stopReason).toBe("error");
      expect(seen).toEqual(["openai:openai_credit"]);
      expect(chatAttemptOutcome(result)).toEqual({
        route: "openai",
        model: FAST_MODEL,
        funding: "openai_credit",
        status,
        refusal: null,
      });
    },
  );

  it("never carries a recovered refusal onto the final turn outcome, even when a later rung fails non-funding", async () => {
    const refusedOutcomes: ChatAttemptOutcome[] = [];
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (_route, _unbilled, funding) => async () => {
        if (funding === "openai_credit")
          return Response.json(
            { error: { code: "credit_balance_exhausted" } },
            { status: 429 },
          );
        return Response.json(
          {
            error: {
              message: "Your credit balance is too low (upstream 500)",
            },
          },
          { status: 500 },
        );
      },
      {
        policy: { mode: "tier" },
        onRefusedAttempt: async (_msg, outcome) => {
          refusedOutcomes.push(outcome);
        },
      },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error("Missing Sol");
    const result = await models.completeSimple(model, syntheticContext);
    expect(refusedOutcomes).toMatchObject([
      {
        route: "openai",
        model: QUALITY_MODEL,
        funding: "openai_credit",
        status: 429,
        refusal: { funding: "openai_credit", kind: "credit_exhausted" },
      },
    ]);
    expect(chatAttemptOutcome(result)).toEqual({
      route: "anthropic",
      model: CHAT_PROVIDERS.anthropic.models.standard,
      funding: "subscriber_credit",
      status: 500,
      refusal: null,
    });
    expect(chatAttemptOutcome(result)?.refusal != null).toBe(false);
  });

  it("distinguishes direct implicit plan, direct paid, direct credit-only, and local paid refusal", async () => {
    for (const selectedTransport of ["chatgpt", "gateway"] as const) {
      const models = createModels();
      for (const provider of cubbyPiProviders(
        (_route, markUnbilled, funding, onTransport) => async () => {
          expect(funding).toBe("openai_credit");
          onTransport?.(selectedTransport);
          if (selectedTransport === "chatgpt") markUnbilled?.();
          return openAiCompleted();
        },
        { policy: { mode: "direct" } },
      ))
        models.setProvider(provider);
      const model = models.getModel("openai", QUALITY_MODEL);
      if (!model) throw new Error("Missing Sol");
      const result = await models.complete(model, syntheticContext, {
        maxRetries: 0,
      });
      expect(chatAttemptOutcome(result)).toEqual({
        route: "openai",
        model: QUALITY_MODEL,
        funding: "openai_credit",
        status: 200,
        refusal: null,
      });
    }

    const geminiModels = createModels();
    for (const provider of cubbyPiProviders(
      (_route, _unbilled, funding) => async () => {
        expect(funding).toBe("google_credit");
        const chunk = {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "ok" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 50,
            candidatesTokenCount: 5,
            totalTokenCount: 55,
          },
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
      { policy: { mode: "direct" } },
    ))
      geminiModels.setProvider(provider);
    const gemini = geminiModels.getModel(
      "google-ai-studio",
      CHAT_PROVIDERS["google-ai-studio"].models.fast,
    );
    if (!gemini) throw new Error("Missing Hydrogen");
    const geminiResult = await geminiModels.completeSimple(
      gemini,
      syntheticContext,
    );
    expect(chatAttemptOutcome(geminiResult)).toEqual({
      route: "google-ai-studio",
      model: CHAT_PROVIDERS["google-ai-studio"].models.fast,
      funding: "google_credit",
      status: 200,
      refusal: null,
    });
    expect(piTokenUsage(geminiResult)).toMatchObject({
      chargedCost: 0,
      costEvidence: { billingReason: "subscriber_credit" },
    });

    const localCreditModels = createModels();
    for (const provider of cubbyPiProviders(
      () => async () =>
        creditRefusedResponse(
          {
            until: Date.parse("2099-11-01T00:00:00Z"),
            reason: "Synthetic credit exhaustion",
          },
          "openai_credit",
        ),
      { policy: { mode: "direct" } },
    ))
      localCreditModels.setProvider(provider);
    const creditModel = localCreditModels.getModel("openai", FAST_MODEL);
    if (!creditModel) throw new Error("Missing Luna");
    const creditRefused = await localCreditModels.complete(
      creditModel,
      syntheticContext,
      { maxRetries: 0 },
    );
    expect(chatAttemptOutcome(creditRefused)?.refusal?.local).toBe(true);
    expect(chatAttemptOutcome(creditRefused)).toMatchObject({
      route: "openai",
      model: FAST_MODEL,
      funding: "openai_credit",
      status: 400,
      refusal: {
        funding: "openai_credit",
        kind: "credit_exhausted",
        local: true,
      },
    });
  });

  it("uses SSE terminal fallback only when no wire error verdict was observed", async () => {
    const observedModels = createModels();
    for (const provider of cubbyPiProviders(
      () => async () =>
        new Response(
          `data: ${JSON.stringify({
            type: "response.failed",
            response: {
              error: {
                code: "server_error",
                message: "Internal fault quoting usage_limit_reached",
              },
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
      { policy: { mode: "direct", funding: "openai_credit" } },
    ))
      observedModels.setProvider(provider);
    const luna = observedModels.getModel("openai", FAST_MODEL);
    if (!luna) throw new Error("Missing Luna");
    const nonRefusal = await observedModels.completeSimple(
      luna,
      syntheticContext,
      { maxRetries: 0 },
    );
    expect(chatAttemptOutcome(nonRefusal)?.refusal).toBeNull();

    const lateModels = createModels();
    for (const provider of cubbyPiProviders(
      () => async () =>
        anthropicStream([
          anthropicStart,
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "x".repeat(70_000) },
          },
          {
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "enforced_spend_limit_reached",
            },
          },
        ]),
      { policy: { mode: "direct", funding: "subscriber_credit" } },
    ))
      lateModels.setProvider(provider);
    const sonnet = lateModels.getModel(
      "anthropic",
      CHAT_PROVIDERS.anthropic.models.standard,
    );
    if (!sonnet) throw new Error("Missing Sonnet");
    const lateRefusal = await lateModels.completeSimple(
      sonnet,
      syntheticContext,
      { maxRetries: 0 },
    );
    expect(chatAttemptOutcome(lateRefusal)?.refusal).toMatchObject({
      funding: "subscriber_credit",
      kind: "credit_exhausted",
      local: false,
    });
  });

  it("maps subscription funding to billingReason plan in piTokenUsage", async () => {
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (_route, markUnbilled, funding, onTransport) => async () => {
        expect(funding).toBe("subscription");
        onTransport?.("chatgpt");
        markUnbilled?.();
        return openAiCompleted();
      },
      { policy: { mode: "direct", funding: "subscription" } },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", QUALITY_MODEL);
    if (!model) throw new Error("Missing Sol");
    const result = await models.complete(model, syntheticContext, {
      maxRetries: 0,
    });
    expect(piTokenUsage(result)).toMatchObject({
      chargedCost: 0,
      costEvidence: { billingReason: "plan" },
    });
  });
});
