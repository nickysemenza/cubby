import {
  CHAT_PROVIDERS,
  FAST_MODEL,
  QUALITY_MODEL,
  getChatModelConfig,
} from "@cubby/schemas/values/ai/models";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyFundingRefusal,
  gatewayFundingRefused,
} from "./funding-refusal";
import {
  type GatewayQuery,
  creditRefusedResponse,
  inferenceFundingHeaders,
  runProviderGateway,
  gatewayFetchThrough,
  type InferenceFunding,
} from "./gateway-request";

const fundingRefused = (
  status: number,
  text: string,
  funding: InferenceFunding,
) => classifyFundingRefusal({ status, text, funding }) !== null;
const terminalRefused = (text: string, funding: InferenceFunding) =>
  classifyFundingRefusal({ text, funding }) !== null;
const openAiCreditRefused = (text: string) =>
  terminalRefused(text, "openai_credit");

// A missing credit key must not silently spend Unified Billing. Only capacity
// refusal advances funding; malformed requests, bad keys and outages stay errors.
describe("inference funding", () => {
  it("labels a subscription-only peer attempt without paid admission", async () => {
    const calls: string[] = [];
    const send = gatewayFetchThrough({
      provider: "openai",
      funding: "subscription",
      beforePaidRequest: async () => {
        calls.push("paid admission");
      },
      testPeer: () => async (request) => {
        calls.push(
          request.headers.get("x-cubby-inference-funding") ?? "missing funding",
        );
        return Response.json(
          { error: { code: "subscription_unavailable" } },
          { status: 429 },
        );
      },
      gateway: async () => {
        throw new Error("must not purchase inference");
      },
    });
    expect(
      (
        await send("https://ai-gateway.invalid/openai/responses", {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(429);
    expect(calls).toEqual(["subscription"]);
  });
  it.each([
    { provider: "anthropic", funding: "subscriber_credit" },
    { provider: "openai", funding: "openai_credit" },
    { provider: "anthropic", funding: "paid" },
    { provider: "openai", funding: "paid" },
  ] satisfies { provider: string; funding: InferenceFunding }[])(
    "sends $provider $funding controls on the funded transport",
    async ({ provider, funding }) => {
      let sent: Request | undefined;
      const endpoint = provider === "openai" ? "responses" : "v1/messages";
      const query: GatewayQuery =
        provider === "openai"
          ? {
              model: QUALITY_MODEL,
              input: [],
              stream: true,
              reasoning: { effort: "high" },
              tools: [{ type: "function", name: "synthetic" }],
            }
          : {
              model: CHAT_PROVIDERS.anthropic.models.standard,
              messages: [],
              stream: true,
              thinking: { type: "adaptive" },
              max_tokens: 512,
            };
      await runProviderGateway({
        accountId: "example-account",
        gatewayId: "cubby",
        token: "example-token",
        provider,
        request: {
          endpoint,
          headers: new Headers(inferenceFundingHeaders(funding)),
          input: new URL(`https://ai-gateway.invalid/${provider}/${endpoint}`),
          init: { method: "POST" },
          signal: undefined,
          query: async () => query,
        },
        controls: {
          metadata: {
            environment: "development",
            feature: "synthetic",
            operation: "probe",
          },
        },
        fetcher: async (input, init) => {
          sent = new Request(input, init);
          return Response.json({});
        },
      });
      expect(sent?.url).toBe(
        funding === "paid"
          ? `https://api.cloudflare.com/client/v4/accounts/example-account/ai/v1/${provider === "openai" ? "responses" : "messages"}`
          : `https://gateway.ai.cloudflare.com/v1/example-account/cubby/${provider}/${endpoint}`,
      );
      expect(sent?.headers.get("cf-aig-byok-alias")).toBe(
        funding === "paid" ? null : "subscriber-credit",
      );
      expect(sent?.headers.get("cf-aig-no-wholesale")).toBe(
        funding === "paid" ? null : "true",
      );
      expect(sent?.headers.get("cf-aig-authorization")).toBe(
        funding === "paid" ? null : "Bearer example-token",
      );
      expect(sent?.headers.get("authorization")).toBe(
        funding === "paid" ? "Bearer example-token" : null,
      );
      expect(sent?.headers.get("cf-aig-gateway-id")).toBe(
        funding === "paid" ? "cubby" : null,
      );
      expect(query.model).toBe(
        provider === "openai"
          ? QUALITY_MODEL
          : CHAT_PROVIDERS.anthropic.models.standard,
      );
      expect(await sent?.json()).toEqual(
        funding === "paid"
          ? {
              ...query,
              model:
                provider === "openai"
                  ? getChatModelConfig(QUALITY_MODEL).unifiedModelId
                  : getChatModelConfig(CHAT_PROVIDERS.anthropic.models.standard)
                      .unifiedModelId,
            }
          : query,
      );
    },
  );

  it("advances past the plan's bare rate limit", () => {
    const body = JSON.stringify({ detail: "Rate limit exceeded" });
    expect(fundingRefused(429, body, "subscription")).toBe(true);
    expect(fundingRefused(429, body, "openai_credit")).toBe(false);
  });

  it.each(["credit_balance_exhausted", "insufficient_quota"])(
    "recognizes OpenAI credit exhaustion %s without treating rate limits as exhausted credit",
    (code) => {
      expect(
        fundingRefused(
          429,
          JSON.stringify({ error: { code } }),
          "openai_credit",
        ),
      ).toBe(true);
      expect(
        fundingRefused(
          429,
          JSON.stringify({ error: { code: "rate_limit_exceeded" } }),
          "openai_credit",
        ),
      ).toBe(false);
    },
  );

  // The Responses envelope usually carries code and type. When it does not,
  // the billing sentence is the refusal, including pi's terminal text.
  it("recognizes OpenAI's no-credits sentence when the envelope has no code", async () => {
    const message =
      "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.";
    const body = JSON.stringify({ error: { message } });
    expect(fundingRefused(429, body, "openai_credit")).toBe(true);
    expect(
      fundingRefused(
        429,
        JSON.stringify({
          error: {
            message,
            type: "insufficient_quota",
            code: "credit_balance_exhausted",
          },
        }),
        "openai_credit",
      ),
    ).toBe(true);
    expect(fundingRefused(500, message, "openai_credit")).toBe(false);
    expect(fundingRefused(429, message, "subscriber_credit")).toBe(false);
    expect(terminalRefused(message, "openai_credit")).toBe(true);
    expect(terminalRefused(`unknown: ${message}`, "openai_credit")).toBe(true);
    expect(
      terminalRefused(
        `Error Code credit_balance_exhausted: ${message}`,
        "openai_credit",
      ),
    ).toBe(true);
    expect(terminalRefused(message, "subscriber_credit")).toBe(false);
    expect(openAiCreditRefused(message)).toBe(true);
    // pi's HTTP-error form carries the body with no code.
    expect(
      openAiCreditRefused(
        `OpenAI API error (429): ${JSON.stringify({ message })}`,
      ),
    ).toBe(true);
    expect(openAiCreditRefused("429 Too Many Requests")).toBe(false);
    expect(
      openAiCreditRefused(`Mail discovery quoted a billing email: ${message}`),
    ).toBe(false);
    expect(
      openAiCreditRefused(
        JSON.stringify({
          input: [{ content: message }],
          error: { message: "The model produced no output" },
        }),
      ),
    ).toBe(false);
    const refusal = {
      until: Date.parse("2099-01-01T00:00:00Z"),
      reason: "Synthetic provider limit",
    };
    expect(
      openAiCreditRefused(
        await creditRefusedResponse(refusal, "subscriber_credit").text(),
      ),
    ).toBe(false);
    expect(
      openAiCreditRefused(
        await creditRefusedResponse(refusal, "openai_credit").text(),
      ),
    ).toBe(true);
  });

  it("identifies a recorded refusal by its funding enum and ignores a transient Google limit", async () => {
    const held = await creditRefusedResponse(
      {
        until: Date.parse("2099-01-01T00:00:00Z"),
        reason: "Synthetic billing limit",
      },
      "google_credit",
    ).json();
    expect(held).toMatchObject({
      error: { type: "cubby_credit_refused", funding: "google_credit" },
    });
    const text = JSON.stringify(held);
    expect(
      classifyFundingRefusal({ status: 400, text, funding: "google_credit" }),
    ).toMatchObject({
      kind: "credit_exhausted",
      local: true,
    });
    expect(fundingRefused(400, text, "subscriber_credit")).toBe(false);
    expect(fundingRefused(400, text, "openai_credit")).toBe(false);
    expect(
      fundingRefused(
        429,
        '{"error":{"status":"RESOURCE_EXHAUSTED","message":"Requests per minute quota exceeded"}}',
        "google_credit",
      ),
    ).toBe(false);
  });

  it("leaves subscription quota refusal to the model owner without internal paid fallback", async () => {
    const calls: string[] = [];
    const send = gatewayFetchThrough({
      provider: "openai",
      funding: "subscription",
      beforePaidRequest: async () => {
        calls.push("admit");
      },
      chatGpt: async () =>
        Response.json(
          { error: { code: "usage_limit_reached" } },
          { status: 429 },
        ),
      gateway: async () => {
        calls.push("paid");
        return Response.json({});
      },
    });
    expect(
      (
        await send("https://ai-gateway.invalid/openai/responses", {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(429);
    expect(calls).toEqual([]);
  });
  // Provider credits have no window budget (ADR 0027): a spent plan budget
  // must never stop a credit attempt, which runs until the provider refuses.
  it.each(["subscriber_credit", "openai_credit"] as const)(
    "transmits a %s attempt regardless of the plan budget",
    async (funding) => {
      const sent: string[] = [];
      const response = await gatewayFetchThrough({
        provider: funding === "openai_credit" ? "openai" : "anthropic",
        funding,
        chatGpt: async () => {
          throw new Error("Credit attempt must bypass OAuth");
        },
        beforePlanRequest: async () =>
          "ChatGPT plan budget reached: $2 of $2 standard cost",
        gateway: async () => {
          sent.push("credit");
          return Response.json({});
        },
      })(
        `https://ai-gateway.invalid/${funding === "openai_credit" ? "openai/responses" : "anthropic/v1/messages"}`,
        {
          method: "POST",
          body: JSON.stringify({
            model: CHAT_PROVIDERS.anthropic.models.standard,
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(sent).toEqual(["credit"]);
    },
  );

  // A workflow that lost its Job must not transmit on a credit key either.
  it.each(["subscriber_credit", "openai_credit"] as const)(
    "stops a %s attempt whose execution admission throws, before transmitting",
    async (funding) => {
      const sent: string[] = [];
      await expect(
        gatewayFetchThrough({
          provider: funding === "openai_credit" ? "openai" : "anthropic",
          funding,
          beforeCreditRequest: async () => {
            throw new Error("Synthetic workflow no longer current");
          },
          gateway: async () => {
            sent.push("credit");
            return Response.json({});
          },
        })(
          `https://ai-gateway.invalid/${funding === "openai_credit" ? "openai/responses" : "anthropic/v1/messages"}`,
          {
            method: "POST",
            body: JSON.stringify({
              model: CHAT_PROVIDERS.anthropic.models.standard,
            }),
          },
        ),
      ).rejects.toThrow("Synthetic workflow no longer current");
      expect(sent).toEqual([]);
    },
  );

  // The ChatGPT plan's quota is shared with the members' own use: a spent
  // plan budget must leave the plan untouched and advance the ladder, and an
  // unladdered call must take its paid path instead.
  it("refuses a plan attempt Cubby's plan budget stops, before the plan is called", async () => {
    const sent: string[] = [];
    const send = (funding: "subscription" | undefined) =>
      gatewayFetchThrough({
        provider: "openai",
        funding,
        beforePaidRequest: async () => undefined,
        beforePlanRequest: async () =>
          "ChatGPT plan budget reached: $2 of $2 standard cost",
        chatGpt: async () => {
          sent.push("plan");
          return Response.json({});
        },
        gateway: async () => {
          sent.push("paid");
          return Response.json({});
        },
      })("https://ai-gateway.invalid/openai/responses", {
        method: "POST",
        body: JSON.stringify({ model: FAST_MODEL }),
      });
    const refused = await send("subscription");
    const body = await refused.text();
    expect(refused.status).toBe(429);
    expect(body).toContain("cubby_plan_budget_reached");
    expect(fundingRefused(429, body, "subscription")).toBe(true);
    expect(sent).toEqual([]);
    expect((await send(undefined)).status).toBe(200);
    expect(sent).toEqual(["paid"]);
  });

  it("requires the named credit key and leaves paid requests unaliased", () => {
    expect(inferenceFundingHeaders("subscriber_credit")).toEqual({
      "cf-aig-byok-alias": "subscriber-credit",
      "cf-aig-no-wholesale": "true",
    });
    expect(inferenceFundingHeaders("paid")).toEqual({});
  });

  it.each([
    [400, "Your credit balance is too low to access the Anthropic API."],
    [400, "You have reached your specified API usage limits."],
    [
      429,
      '{"error":{"type":"rate_limit_error","message":"enforced_spend_limit_reached"}}',
    ],
  ])("advances credit funding on capacity refusal %s", (status, body) => {
    expect(fundingRefused(status, body, "subscriber_credit")).toBe(true);
  });

  it.each([
    [400, "tool_choice is invalid"],
    [401, "invalid x-api-key"],
    [429, "AI Gateway admission is waiting for shared capacity"],
    [
      429,
      '{"error":{"type":"rate_limit_error","message":"Requests per minute limit exceeded"}}',
    ],
    [500, "Your credit balance is too low"],
  ])("preserves non-funding failure %s", (status, body) => {
    expect(fundingRefused(status, body, "subscriber_credit")).toBe(false);
  });

  it("names when a refusal lifts and whether Cubby answered it", () => {
    const now = Date.parse("2026-10-20T00:00:00Z");
    expect(
      classifyFundingRefusal(
        {
          status: 400,
          text: "Your credit balance is too low. You will regain access on 2026-11-01 at 00:00 UTC.",
          funding: "subscriber_credit",
        },
        now,
      ),
    ).toEqual({
      funding: "subscriber_credit",
      kind: "credit_exhausted",
      local: false,
      until: Date.parse("2026-11-01T00:00:00Z"),
    });
    expect(
      classifyFundingRefusal({
        text: '{"error":{"type":"cubby_plan_budget_reached"}}',
        funding: "subscription",
      }),
    ).toMatchObject({ kind: "plan_budget", local: true });
    expect(
      classifyFundingRefusal({
        text: "Insufficient unified billing balance",
        funding: "paid",
      }),
    ).toMatchObject({ kind: "gateway_balance_empty", local: false });
  });

  it("recognizes subscription exhaustion without retrying the paid stage", () => {
    const body = '{"error":{"code":"usage_limit_reached"}}';
    expect(fundingRefused(429, body, "subscription")).toBe(true);
    expect(fundingRefused(402, body, "subscription")).toBe(false);
    expect(fundingRefused(429, body, "paid")).toBe(false);
  });

  it.each([
    [
      "subscriber_credit",
      400,
      "Your credit balance is too low to access the Anthropic API.",
    ],
    ["openai_credit", 429, '{"error":{"code":"credit_balance_exhausted"}}'],
    [
      "google_credit",
      402,
      '{"error":{"message":"Your prepayment credits are depleted."}}',
    ],
  ] as const)(
    "scopes %s refusals to their funding source",
    (source, status, text) => {
      for (const candidate of [
        "subscriber_credit",
        "openai_credit",
        "google_credit",
      ] as const) {
        expect(fundingRefused(status, text, candidate)).toBe(
          source === candidate,
        );
        expect(terminalRefused(text, candidate)).toBe(source === candidate);
      }
    },
  );

  it("recognizes a Google credit refusal without knowing the funding source", () => {
    const body =
      '{"error":{"message":"Your prepayment credits are depleted."}}';
    expect(gatewayFundingRefused(400, body)).toBe(true);
    expect(gatewayFundingRefused(401, body)).toBe(false);
  });

  it.each([
    '{"error":{"type":"cubby_subscription_unavailable"}}',
    '{"error":{"code":"subscription_unavailable"}}',
  ])("recognizes a local subscription refusal in %s", (text) => {
    expect(
      classifyFundingRefusal({
        status: 429,
        text,
        funding: "subscription",
      }),
    ).toMatchObject({ kind: "plan_unsupported", local: true });
  });

  it.each([
    {
      status: 403,
      text: '{"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"}',
      expected: "gateway_balance_empty",
    },
    {
      status: 402,
      text: '{"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"}',
      expected: "gateway_balance_empty",
    },
    {
      status: 400,
      text: "Provider 'openai' has no BYOK credential named 'default'.",
      expected: "byok_missing",
    },
    {
      status: 500,
      text: '{"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"}',
      expected: null,
    },
    {
      status: 401,
      text: "Provider 'openai' has no BYOK credential named 'default'.",
      expected: null,
    },
    {
      status: 429,
      text: "Insufficient unified billing balance",
      expected: null,
    },
  ] as const)(
    "enforces paid status rules for HTTP $status ($expected)",
    ({ status, text, expected }) => {
      expect(
        classifyFundingRefusal({ status, text, funding: "paid" })?.kind ?? null,
      ).toBe(expected);
      expect(gatewayFundingRefused(status, text)).toBe(expected !== null);
    },
  );

  it.each([
    {
      funding: "subscription" as const,
      status: 429,
      text: '{"error":{"code":"usage_limit_reached"',
    },
    {
      funding: "openai_credit" as const,
      status: 429,
      text: '{"error":{"code":"credit_balance_exhausted"',
    },
    {
      funding: "subscriber_credit" as const,
      status: 400,
      text: '{"error":{"message":"Your credit balance is too low"',
    },
    {
      funding: "paid" as const,
      status: 403,
      text: '{"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"',
    },
    {
      funding: "subscription" as const,
      status: 429,
      text: JSON.stringify({
        input: [{ content: '{"code":"usage_limit_reached"}' }],
        error: { code: "server_error", message: "Upstream fault" },
      }),
    },
    {
      funding: "paid" as const,
      status: 403,
      text: JSON.stringify({
        error: {
          type: "cubby_admission_refused",
          message: "Insufficient unified billing balance",
        },
      }),
    },
  ])(
    "rejects incomplete or echoed JSON envelopes on $funding ($status)",
    ({ funding, status, text }) => {
      expect(classifyFundingRefusal({ funding, status, text })).toBeNull();
    },
  );
});
