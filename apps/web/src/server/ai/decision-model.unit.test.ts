import { runEntityId } from "@cubby/schemas/identifiers";
import {
  CHAT_CLASSIFIER_MODEL,
  DECISION_MODEL,
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
  FAST_MODEL,
  INCLUDED_DECISION_MODEL,
  RETIRED_FAST_VISION_DECISION_MODEL,
  RETIRED_INCLUDED_DECISION_MODEL,
  TYPESAFE_DECISION_MODEL,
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

import {
  DECISION_MAX_CANDIDATES,
  DecisionChoiceViolationError,
  type DecisionChoiceResponse,
  type DecisionPort,
  decisionModelFor,
  runDecisionChoice,
  runDecisionChoices,
  settleDecisionWorkItems,
} from "~/server/ai/decision-model";
import { runProviderGateway } from "~/server/ai/gateway-request";
import { type DecisionImage } from "~/server/ai/policy/decision-choice";
import * as modelAnswer from "~/server/ai/repo/model-answer";
import * as usageModule from "~/server/ai/usage";
import * as cfEnv from "~/server/cf-env";
import type { Database } from "~/server/db";

import { gatewayEgressInput } from "./gateway-egress-contract";
import { FIELD_SUGGESTION_FEATURE } from "./policy/features";

// Pinned explicitly to the default text model exercised by most cases below.
const base = {
  decisionModel: DECISION_MODEL,
  feature: { ...FIELD_SUGGESTION_FEATURE, cache: false },
  subject: "pick one",
  rules: "Choose one.",
  usage: {
    operation: "jev-test",
    cacheStatus: "none" as const,
    runId: runEntityId.parse("00000000-0000-4000-8000-000000000001"),
  },
};

function answerFor(
  choice: string,
  probabilities: Record<string, number>,
): DecisionChoiceResponse {
  return {
    answers: {
      selection: { type: "choice", choice, confidence: 0.7, probabilities },
    },
  };
}

function keyedC0Answers(ids: Iterable<string>) {
  return Object.fromEntries(
    Array.from(ids, (id) => [
      id,
      {
        type: "choice" as const,
        choice: "c0",
        confidence: 1,
        probabilities: { c0: 1 },
      },
    ]),
  );
}

/** The model a REST `/ai/run` request names in its body. */
function sentModel(init: RequestInit | undefined): string {
  return JSON.parse(String(init?.body)).model;
}

function decisionPortFor(
  choice: string,
  probabilities: Record<string, number>,
) {
  const port: DecisionPort = vi.fn(async () =>
    answerFor(choice, probabilities),
  );
  return port;
}

// This suite owns decision parsing/batching; the Worker suite owns direct egress.
function resetDecisionTransport() {
  const fixture = fromPartial<Env>({
    AI_GATEWAY_EGRESS: {
      getByName: () =>
        fromPartial<ReturnType<Env["AI_GATEWAY_EGRESS"]["getByName"]>>({
          fetch: async (request: Request) => {
            const body = gatewayEgressInput.parse(await request.json());
            const headers = new Headers(body.headers);
            headers.set("cf-aig-gateway-id", "cubby");
            headers.set(
              "cf-aig-skip-cache",
              String(body.controls.skipCache ?? false),
            );
            headers.set(
              "cf-aig-collect-log-payload",
              String(body.controls.collectPayload ?? true),
            );
            if (body.provider !== "workers-ai") {
              return runProviderGateway({
                accountId: "acct",
                gatewayId: "cubby",
                token: "dev-token",
                provider: body.provider,
                request: {
                  input: `https://synthetic.invalid/${body.provider}/${body.endpoint}`,
                  init: { method: "POST" },
                  endpoint: body.endpoint,
                  headers,
                  query: async () => body.query,
                  signal: request.signal,
                },
                controls: body.controls,
              });
            }
            return globalThis.fetch("https://synthetic.invalid/ai/run", {
              method: "POST",
              headers,
              signal: request.signal,
              body: JSON.stringify({
                model: body.endpoint.replace("run/", ""),
                input: body.query,
              }),
            });
          },
        }),
    },
  });
  cfEnv.setCfEnv(fixture);
}

beforeEach(resetDecisionTransport);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cfEnv.setCfEnv(undefined);
});

describe("runDecisionChoice", () => {
  it("accepts media beyond the text byte budget and strips dimension metadata", async () => {
    const port = decisionPortFor("c0", { c0: 0.9, none: 0.1 });
    const image = {
      content_type: "image/webp" as const,
      base64: "AAAA".repeat(20_000),
      width: 4000,
      height: 4000,
    };
    await runDecisionChoice({
      ...base,
      choices: ["one"],
      images: [image],
      port,
    });
    expect(port).toHaveBeenCalledWith(
      expect.objectContaining({
        images: [{ content_type: "image/webp", base64: image.base64 }],
      }),
    );
  });

  it.each<{ images: DecisionImage[]; error: RegExp }>([
    {
      images: Array(10).fill("data:image/png;base64,AAAA"),
      error: /at most 9/,
    },
    { images: ["https://example.com/image.png"], error: /embedded/ },
    { images: ["data:image/gif;base64,AAAA"], error: /embedded/ },
    { images: ["data:image/png;base64,AA=A"], error: /invalid base64/ },
    {
      images: [
        {
          content_type: "image/jpeg",
          base64: "AAAA",
          width: 4001,
          height: 4000,
        },
      ],
      error: /16 megapixels/,
    },
    {
      images: [{ content_type: "image/png", base64: "AAAA", width: 1 }],
      error: /both width and height/,
    },
    {
      images: [{ content_type: "image/png", base64: "AAAA".repeat(1_398_102) }],
      error: /4 MiB/,
    },
    {
      images: Array.from({ length: 3 }, () => ({
        content_type: "image/png",
        base64: "AAAA".repeat(1_000_000),
      })),
      error: /8 MiB/,
    },
  ])(
    "rejects invalid media before the model: $error",
    async ({ images, error }) => {
      const port: DecisionPort = vi.fn();
      await expect(
        runDecisionChoice({ ...base, choices: ["one"], images, port }),
      ).rejects.toThrow(error);
      expect(port).not.toHaveBeenCalled();
    },
  );

  // Images must override even a pinned Jev and survive the native gateway envelope.
  it("forces Clef for embedded images instead of a pinned text-only model", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json(answerFor("c0", { c0: 0.9, none: 0.1 })),
    );
    vi.stubGlobal("fetch", fetch);
    const images = ["data:image/png;base64,aGVsbG8="];
    await runDecisionChoice({
      ...base,
      choices: ["one"],
      decisionModel: DECISION_MODEL,
      images,
    });
    const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({
      model: VISION_DECISION_MODEL,
      input: { model: "clef-2", images },
    });
  });

  it.each([
    {
      label: "Retry-After 2",
      retryAfter: "2",
      decisionModel: DECISION_MODEL,
      waitMs: 1_999,
    },
    {
      label: "Retry-After Tue, 01 Sep 2026 00:00:02 GMT",
      retryAfter: "Tue, 01 Sep 2026 00:00:02 GMT",
      decisionModel: DECISION_MODEL,
      waitMs: 1_999,
    },
    {
      label: "headerless 429 on unpinned text route",
      retryAfter: null,
      decisionModel: undefined,
      waitMs: null,
    },
  ])(
    "recovers after $label without changing the choice request",
    async ({ retryAfter, decisionModel, waitMs }) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-01T00:00:00Z"));
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response("Wholesale Rate limited", {
            status: 429,
            headers:
              retryAfter === null ? undefined : { "Retry-After": retryAfter },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(answerFor("c0", { c0: 0.9, none: 0.1 }))),
        );
      vi.stubGlobal("fetch", fetch);
      let callsBeforeRetry: number | null = null;
      await Promise.all([
        expect(
          runDecisionChoice({ ...base, decisionModel, choices: ["one"] }),
        ).resolves.toMatchObject({
          selectedIndex: 0,
        }),
        (async () => {
          if (waitMs !== null) {
            await vi.advanceTimersByTimeAsync(waitMs);
            callsBeforeRetry = fetch.mock.calls.length;
          }
          await vi.runAllTimersAsync();
        })(),
      ]);
      expect(callsBeforeRetry).toBe(waitMs === null ? null : 1);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(sentModel(fetch.mock.calls[0]?.[1])).toBe(DECISION_MODEL);
      expect(sentModel(fetch.mock.calls[1]?.[1])).toBe(DECISION_MODEL);
      expect(fetch.mock.calls[0]?.[1].body).toEqual(
        fetch.mock.calls[1]?.[1].body,
      );
    },
  );

  it.each([
    { status: 429, retryAfter: null, attempts: 3 },
    { status: 429, retryAfter: "60", attempts: 1 },
    { status: 503, retryAfter: null, attempts: 1 },
  ])(
    "bounds retries for $status with Retry-After $retryAfter",
    async ({ status, retryAfter, attempts }) => {
      vi.useFakeTimers();
      const fetch = vi.fn(
        async () =>
          new Response("Provider unavailable", {
            status,
            headers:
              retryAfter === null ? undefined : { "Retry-After": retryAfter },
          }),
      );
      vi.stubGlobal("fetch", fetch);
      await Promise.all([
        expect(
          runDecisionChoice({ ...base, choices: ["one"] }),
        ).rejects.toThrow(FIELD_SUGGESTION_FEATURE.model),
        vi.runAllTimersAsync(),
      ]);
      expect(fetch).toHaveBeenCalledTimes(attempts);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([401, 402])(
    "preserves the complete provider %s rejection and typed stop",
    async (status) => {
      const body = "synthetic provider diagnostic ".repeat(20);
      vi.stubGlobal("fetch", async () => new Response(body, { status }));
      const { GatewayProviderStopError } =
        await import("./gateway-egress-client");
      const { findErrorCause } = await import("~/lib/error-diagnostics");
      const failure = await runDecisionChoice({
        ...base,
        choices: ["one"],
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(
        findErrorCause(
          failure,
          (cause): cause is InstanceType<typeof GatewayProviderStopError> =>
            cause instanceof GatewayProviderStopError,
        ),
      ).toMatchObject({
        status,
        kind: status === 402 ? "funding" : "configuration",
        message: expect.stringContaining(body),
      });
    },
  );

  it("surfaces an unfinished run's state and errors instead of a generic parse failure", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            result: { state: "Failed" },
            success: false,
            errors: [{ code: 5000, message: "synthetic run failure" }],
            messages: [],
          }),
        ),
    );
    const failure = runDecisionChoice({
      ...base,
      decisionModel: TYPESAFE_DECISION_MODEL,
      choices: ["one"],
    });
    await expect(failure).rejects.toThrow(/Failed/);
    await expect(failure).rejects.toThrow(/synthetic run failure/);
  });

  it("aborts a stalled gateway request at the overall deadline", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetch);
    await Promise.all([
      expect(runDecisionChoice({ ...base, choices: ["one"] })).rejects.toThrow(
        "30-second deadline",
      ),
      vi.advanceTimersByTimeAsync(30_000),
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("throws on a roster beyond the choice limit instead of truncating it", async () => {
    const choices = Array.from(
      { length: DECISION_MAX_CANDIDATES + 1 },
      (_, i) => `candidate-${i}`,
    );
    const port: DecisionPort = vi.fn();

    await expect(runDecisionChoice({ ...base, choices, port })).rejects.toThrow(
      /at most 254/,
    );
    expect(port).not.toHaveBeenCalled();
  });

  it("bounds the input by UTF-8 bytes, not characters", async () => {
    const port: DecisionPort = vi.fn();

    // 10k four-byte emoji is 10k characters but 40k bytes.
    await expect(
      runDecisionChoice({
        ...base,
        subject: "🙂".repeat(10_000),
        choices: ["one"],
        port,
      }),
    ).rejects.toThrow(/exceeds/);
    expect(port).not.toHaveBeenCalled();
  });

  it("offers none by default and resolves it to a null index with its confidence", async () => {
    const port = decisionPortFor("none", { c0: 0.2, none: 0.8 });

    const result = await runDecisionChoice({
      ...base,
      choices: ["a product"],
      port,
    });

    expect(port).toHaveBeenCalledWith(
      expect.objectContaining({
        questions: {
          selection: expect.objectContaining({
            criteria: { c0: "a product", none: expect.any(String) },
          }),
        },
      }),
    );
    expect(result).toEqual({
      selectedIndex: null,
      confidence: "medium",
      probability: 0.8,
      ranked: [{ index: 0, probability: 0.2 }],
    });
  });

  it("omits none for an exhaustive vocabulary and rejects a none answer", async () => {
    const port = decisionPortFor("c1", { c0: 0.1, c1: 0.9 });

    const result = await runDecisionChoice({
      ...base,
      choices: ["red", "blue"],
      allowNone: false,
      port,
    });

    expect(port).toHaveBeenCalledWith(
      expect.objectContaining({
        questions: {
          selection: expect.objectContaining({
            criteria: { c0: "red", c1: "blue" },
          }),
        },
      }),
    );
    expect(result).toEqual({
      selectedIndex: 1,
      confidence: "high",
      probability: 0.9,
      ranked: [
        { index: 1, probability: 0.9 },
        { index: 0, probability: 0.1 },
      ],
    });

    await expect(
      runDecisionChoice({
        ...base,
        choices: ["red"],
        allowNone: false,
        port: decisionPortFor("none", { c0: 0.1, none: 0.9 }),
      }),
    ).rejects.toThrow(DecisionChoiceViolationError);
  });

  // A choice outside the roster is a provider violation: ask the same roster
  // once more, then fail with both raw answers and no stored choice.
  it("asks once more after an off-roster choice, then fails with the raw answers", async () => {
    const offRoster = answerFor("c7", { c0: 0.1, none: 0.9 });
    const recovering = vi
      .fn<DecisionPort>()
      .mockResolvedValueOnce(offRoster)
      .mockResolvedValueOnce(answerFor("c0", { c0: 0.9, none: 0.1 }));
    await expect(
      runDecisionChoice({ ...base, choices: ["red"], port: recovering }),
    ).resolves.toMatchObject({ selectedIndex: 0 });
    expect(recovering.mock.calls[1]).toEqual(recovering.mock.calls[0]);

    const violating = vi
      .fn<DecisionPort>()
      .mockResolvedValueOnce(offRoster)
      .mockResolvedValueOnce(answerFor("c0", { c0: 0.2, none: 0.1 }));
    const failure = runDecisionChoice({
      ...base,
      choices: ["red"],
      port: violating,
    });
    await expect(failure).rejects.toThrow(DecisionChoiceViolationError);
    await expect(failure).rejects.toThrow(
      /first .*then .*Answers: .*"choice":"c7".*"choice":"c0"/,
    );
    expect(violating).toHaveBeenCalledTimes(2);
  });

  it("refuses an empty roster without asking the model", async () => {
    const port = decisionPortFor("none", { none: 1 });
    await expect(
      runDecisionChoice({ ...base, choices: [], port }),
    ).rejects.toThrow(/at least one choice/);
    expect(port).not.toHaveBeenCalled();
  });

  it("throws decision failures and invalid distributions instead of answering elsewhere", async () => {
    const failing: DecisionPort = vi.fn(async () => {
      throw new Error("gateway timeout");
    });
    await expect(
      runDecisionChoice({ ...base, choices: ["one"], port: failing }),
    ).rejects.toThrow("gateway timeout");

    await expect(
      runDecisionChoice({
        ...base,
        choices: ["one"],
        port: decisionPortFor("c0", { c0: 0.6, none: 0.1 }),
      }),
    ).rejects.toThrow("do not normalize");
  });

  it.each([
    { model: TYPESAFE_DECISION_MODEL, selector: undefined },
    { model: VISION_DECISION_MODEL, selector: "clef-2" },
    { model: RETIRED_FAST_VISION_DECISION_MODEL, selector: "clef-flash" },
  ])(
    "passes the selected $model through shared egress",
    async ({ model, selector }) => {
      // Jev wraps its answer in a completed run; Clef returns it directly.
      const sent: { url: string; init: RequestInit | undefined }[] = [];
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
        sent.push({ url: String(url), init });
        return Promise.resolve(
          new Response(
            JSON.stringify(
              selector
                ? answerFor("c0", { c0: 0.9, c1: 0.05, none: 0.05 })
                : {
                    state: "Completed",
                    result: answerFor("c0", { c0: 0.9, c1: 0.05, none: 0.05 }),
                  },
            ),
          ),
        );
      });

      const result = await runDecisionChoice({
        ...base,
        decisionModel: model,
        subject: "pick red",
        choices: ["red", "blue"],
      });

      expect(result).toEqual({
        selectedIndex: 0,
        confidence: "high",
        probability: 0.9,
        ranked: [
          { index: 0, probability: 0.9 },
          { index: 1, probability: 0.05 },
        ],
      });
      const [call] = sent;
      expect(new Headers(call?.init?.headers).get("authorization")).toBeNull();
      const sentBody = JSON.parse(String(call?.init?.body));
      expect(sentBody.model).toBe(model);
      expect(sentBody.input).toMatchObject({ state: "pick red" });
      expect(sentBody.input.model).toBe(selector);
    },
  );

  it.each([
    TYPESAFE_DECISION_MODEL,
    VISION_DECISION_MODEL,
    RETIRED_FAST_VISION_DECISION_MODEL,
  ] as const)(
    "refuses an included-only %s request before gateway transmission",
    async (decisionModel) => {
      const send = vi.fn();
      vi.stubGlobal("fetch", send);
      await expect(
        runDecisionChoice({
          ...base,
          decisionModel,
          choices: ["red", "blue"],
          usage: { ...base.usage, funding: "included" },
        }),
      ).rejects.toMatchObject({ reason: "ai_funding_window" });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([RETIRED_INCLUDED_DECISION_MODEL, INCLUDED_DECISION_MODEL] as const)(
    "routes %s through Gemini Decisions with named credit and validates usage",
    async (decisionModel) => {
      const sent: { url: string; headers: Headers; body: unknown }[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        sent.push({
          url: String(url),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        return Response.json({
          ...answerFor("c1", { c0: 0.02, c1: 0.97, none: 0.01 }),
          usage: {
            total_input_tokens: sent.length === 1 ? 120 : -1,
            total_output_tokens: 0,
          },
        });
      });
      const onTokenUsage = vi.fn();
      const args = {
        ...base,
        usage: { ...base.usage, funding: "included" as const },
        decisionModel,
        choices: ["red", "blue"],
        onTokenUsage,
      };
      const pick = await runDecisionChoice(args);
      expect(pick).toMatchObject({ selectedIndex: 1, probability: 0.97 });
      expect(onTokenUsage).toHaveBeenCalledWith({
        inputTokens: 120,
        outputTokens: 0,
      });
      expect(sent[0]).toMatchObject({
        url: "https://gateway.ai.cloudflare.com/v1/acct/cubby/google-ai-studio/v1beta/decisions",
        body: {
          model: decisionModel,
          input: base.subject,
          questions: {
            selection: { type: "choice", criteria: { c0: "red", c1: "blue" } },
          },
        },
      });
      expect(sent[0]?.headers.get("cf-aig-byok-alias")).toBe(
        "subscriber-credit",
      );
      expect(sent[0]?.headers.get("cf-aig-no-wholesale")).toBe("true");
      await expect(runDecisionChoice(args)).rejects.toThrow(
        /invalid choice response/,
      );
    },
  );

  it("routes pinned OpenAI Decisions Luna over subscriber-credit BYOK passthrough for text and images and surfaces refusals", async () => {
    const sent: {
      url: string;
      headers: Headers;
      body: Record<string, unknown>;
    }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body,
      });
      if (sent.length === 3) {
        return Response.json({
          answers: [{ name: "selection", type: "refusal", refusal: "policy" }],
          usage: { input_tokens: 50, output_tokens: 0 },
        });
      }
      return Response.json({
        answers: [
          {
            name: "selection",
            type: "choice",
            choice: "c1",
            confidence: 0.92,
            probabilities: [
              { value: "c0", probability: 0.05 },
              { value: "c1", probability: 0.92 },
              { value: "none", probability: 0.03 },
            ],
          },
        ],
        usage: { input_tokens: 120, output_tokens: 0 },
      });
    });

    const tokens: {
      inputTokens: number | null;
      outputTokens: number | null;
    }[] = [];
    const textResult = await runDecisionChoice({
      ...base,
      decisionModel: CHAT_CLASSIFIER_MODEL,
      subject: "pick blue",
      choices: ["red", "blue"],
      onTokenUsage: (usage) => tokens.push(usage),
    });
    expect(textResult).toEqual({
      selectedIndex: 1,
      confidence: "high",
      probability: 0.92,
      ranked: [
        { index: 1, probability: 0.92 },
        { index: 0, probability: 0.05 },
      ],
    });
    expect(tokens).toEqual([{ inputTokens: 120, outputTokens: 0 }]);
    expect(sent[0]).toMatchObject({
      url: "https://gateway.ai.cloudflare.com/v1/acct/cubby/openai/decisions",
      body: {
        model: FAST_MODEL,
        input: JSON.stringify({ state: "pick blue" }),
        questions: [
          expect.objectContaining({
            type: "choice",
            name: "selection",
          }),
        ],
      },
    });
    expect(sent[0]!.headers.get("cf-aig-byok-alias")).toBe("subscriber-credit");
    expect(sent[0]!.headers.get("cf-aig-no-wholesale")).toBe("true");
    expect(sent[0]!.headers.get("cf-aig-authorization")).toBe(
      "Bearer dev-token",
    );
    expect(sent[0]!.headers.get("authorization")).toBeNull();

    // Vision-capable pinned Luna stays pinned on image questions and forwards input_image parts.
    await runDecisionChoice({
      ...base,
      decisionModel: CHAT_CLASSIFIER_MODEL,
      subject: "inspect photo",
      choices: ["red", "blue"],
      images: [{ content_type: "image/png", base64: "aGVsbG8=" }],
    });
    expect(sent[1]).toMatchObject({
      url: "https://gateway.ai.cloudflare.com/v1/acct/cubby/openai/decisions",
      body: {
        model: FAST_MODEL,
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: JSON.stringify({ state: "inspect photo" }),
              },
              {
                type: "input_image",
                image_url: "data:image/png;base64,aGVsbG8=",
              },
            ],
          },
        ],
      },
    });

    await expect(
      runDecisionChoice({
        ...base,
        decisionModel: CHAT_CLASSIFIER_MODEL,
        subject: "refused",
        choices: ["red", "blue"],
      }),
    ).rejects.toThrow(/refused/i);
  });

  it.each([
    { answers: {} },
    answerFor("c0", { c0: 1.1, none: -0.1 }),
    {
      answers: {
        ...answerFor("c0", { c0: 0.9, none: 0.1 }).answers,
        extra: answerFor("c0", { c0: 0.9, none: 0.1 }).answers.selection,
      },
    },
    {
      ...answerFor("c0", { c0: 0.9, none: 0.1 }),
      usage: { input_tokens: 1.5, output_tokens: 0 },
    },
    {
      ...answerFor("c0", { c0: 0.9, none: 0.1 }),
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 1.5 },
      },
    },
    {
      ...answerFor("c0", { c0: 0.9, none: 0.1 }),
      usage: { input_tokens: 2_147_483_648 },
    },
  ])("rejects malformed flat Clef answers: %j", async (response) => {
    vi.stubGlobal("fetch", async () => Response.json(response));
    await expect(
      runDecisionChoice({
        ...base,
        decisionModel: VISION_DECISION_MODEL,
        choices: ["one"],
      }),
    ).rejects.toThrow("Decision model returned an invalid choice response.");
  });

  it("preserves omitted Workers AI output_tokens as null instead of zero", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        ...answerFor("c0", { c0: 0.9, none: 0.1 }),
        usage: { input_tokens: 10 },
      }),
    );
    const tokens: {
      inputTokens: number | null;
      outputTokens: number | null;
    }[] = [];
    await runDecisionChoice({
      ...base,
      decisionModel: VISION_DECISION_MODEL,
      choices: ["one"],
      onTokenUsage: (usage) => tokens.push(usage),
    });
    expect(tokens).toEqual([{ inputTokens: 10, outputTokens: null }]);
  });

  // Regression: a per-call coin flip split one question across two cache
  // keys, so a repeat paid for a second model answer half the time.
  it("answers a repeated unpinned question from one model's cache", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      sent.push(sentModel(init));
      return Response.json(answerFor("c0", { c0: 0.9, c1: 0.05, none: 0.05 }));
    });
    const input = {
      ...base,
      decisionModel: undefined,
      feature: FIELD_SUGGESTION_FEATURE,
      subject: `synthetic split trial ${crypto.randomUUID()}`,
      choices: ["red", "blue"],
    };
    for (let call = 0; call < 6; call += 1)
      expect((await runDecisionChoice(input)).selectedIndex).toBe(0);
    expect(sent).toEqual([DECISION_MODEL]);
  });

  it("isolates and reuses each model's cached choice for the same input", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      sent.push(sentModel(init));
      const clef = sentModel(init) === VISION_DECISION_MODEL;
      return Response.json(
        clef
          ? answerFor("c1", { c0: 0.05, c1: 0.9, none: 0.05 })
          : answerFor("c0", { c0: 0.9, c1: 0.05, none: 0.05 }),
      );
    });
    const input = {
      ...base,
      feature: FIELD_SUGGESTION_FEATURE,
      subject: `synthetic cache trial ${crypto.randomUUID()}`,
      choices: ["red", "blue"],
    };
    const jev = { ...input, decisionModel: DECISION_MODEL };
    const clef = { ...input, decisionModel: VISION_DECISION_MODEL };
    expect((await runDecisionChoice(jev)).selectedIndex).toBe(0);
    expect((await runDecisionChoice(clef)).selectedIndex).toBe(1);
    expect((await runDecisionChoice(jev)).selectedIndex).toBe(0);
    expect((await runDecisionChoice(clef)).selectedIndex).toBe(1);
    expect(sent).toHaveLength(2);
  });
});

describe("runDecisionChoices", () => {
  // A failed question must not return while another question still owns a
  // model call, cache lease, or the caller's database scope.
  it("settles started sibling work before reporting a batch failure", async () => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const failure = new Error("Synthetic independent question failure");
    let finished = false;
    const pending = runDecisionChoices([
      {
        ...base,
        choices: ["one"],
        port: async () => {
          started.resolve();
          await release.promise;
          return answerFor("c0", { c0: 0.9, none: 0.1 });
        },
      },
      {
        ...base,
        choices: ["one"],
        port: async () => {
          throw failure;
        },
      },
    ])
      .then(
        () => null,
        (error: unknown) => error,
      )
      .finally(() => {
        finished = true;
      });
    try {
      await started.promise;
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(finished).toBe(false);
      release.resolve();
      expect(await pending).toBe(failure);
    } finally {
      release.resolve();
      await pending;
    }
  });

  it("batches cold questions, maps answers by id, and retains individual cache entries", async () => {
    const tokenCounts: number[] = [];
    const requests: {
      state: string;
      questions: Record<string, { criteria: Record<string, string> }>;
    }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const questions = body.questions ?? body.input.questions;
      const state =
        typeof body.input === "string" ? body.input : body.input.state;
      requests.push({ state, questions });
      return Response.json({
        usage: { total_input_tokens: 9, total_output_tokens: 2 },
        // Questions arrive after independent cache preparation; insertion order
        // does not identify the original question. Return reversed keyed answers.
        answers: Object.fromEntries(
          Object.keys(questions)
            .reverse()
            .map((id) => [
              id,
              {
                type: "choice",
                choice: id === "q1" ? "c1" : "c0",
                confidence: 0.9,
                probabilities:
                  id === "q1" ? { c0: 0.1, c1: 0.9 } : { c0: 0.9, c1: 0.1 },
              },
            ]),
        ),
      });
    });
    const inputs = ["first", "second"].map((label) => ({
      ...base,
      feature: FIELD_SUGGESTION_FEATURE,
      subject: `synthetic ${label} ${crypto.randomUUID()}`,
      choices: ["red", "blue"],
      allowNone: false,
      onTokenUsage: (usage: { inputTokens: number | null }) =>
        tokenCounts.push(usage.inputTokens ?? 0),
    }));
    const results = await runDecisionChoices(inputs);
    expect(requests).toHaveLength(1);
    expect(Object.keys(requests[0]!.questions)).toHaveLength(2);
    expect(results.map((result) => result.selectedIndex)).toEqual([0, 1]);
    expect(tokenCounts.reduce((sum, count) => sum + count, 0)).toBe(9);
    expect(await runDecisionChoice(inputs[1]!)).toEqual(results[1]);
    expect(await runDecisionChoices([inputs[1]!, inputs[0]!])).toEqual([
      results[1],
      results[0],
    ]);
    expect(requests).toHaveLength(1);
  });

  // Independent list operations must share one decision wave without losing
  // their individual cache keys. A warm sibling must never reach the model.
  it("batches prepared list misses and reuses answers across singleton entry points", async () => {
    const requests: number[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const questions = body.questions ?? body.input.questions;
      requests.push(Object.keys(questions).length);
      return Response.json({
        answers: keyedC0Answers(Object.keys(questions)),
      });
    });
    const inputs = ["warm", "cold-a", "cold-b"].map((label) => ({
      ...base,
      feature: FIELD_SUGGESTION_FEATURE,
      subject: `synthetic list ${label} ${crypto.randomUUID()}`,
      choices: ["one"],
      allowNone: false,
    }));
    await runDecisionChoice(inputs[0]!);
    const { withAiInputs } = await import("./evaluation-inputs");
    const expected = await Promise.all(
      inputs.map((input) => withAiInputs(true, () => runDecisionChoice(input))),
    );
    expect(expected.map((result) => result.inputs)).toEqual([
      [expect.anything()],
      [expect.anything()],
      [expect.anything()],
    ]);
    const results = await settleDecisionWorkItems(inputs, (input) =>
      withAiInputs(false, () => runDecisionChoice(input)),
    );
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    expect(
      results.map((result) =>
        result.status === "fulfilled" ? result.value.inputs : null,
      ),
    ).toEqual(expected.map((result) => result.inputs));
    expect(requests).toEqual([1, 2]);
    await runDecisionChoice(inputs[1]!);
    const reversed = [...inputs].reverse();
    const warmReversed = await settleDecisionWorkItems(
      reversed,
      async (input) => ({
        subject: input.subject,
        decision: await runDecisionChoice(input),
      }),
    );
    expect(warmReversed).toEqual(
      reversed.map((input) => ({
        status: "fulfilled",
        value: {
          subject: input.subject,
          decision: expect.objectContaining({ selectedIndex: 0 }),
        },
      })),
    );
    expect(requests).toEqual([1, 2]);
  });

  it("keeps nested pair work in its owning page's request batch", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const ids = Object.keys(body.questions ?? body.input.questions);
      sizes.push(ids.length);
      return Response.json({
        answers: Object.fromEntries(
          ids.map((id) => [
            id,
            {
              type: "choice",
              choice: "c0",
              confidence: 0.9,
              probabilities: { c0: 0.9, c1: 0.1 },
            },
          ]),
        ),
      });
    });
    const results = await settleDecisionWorkItems(
      ["first", "second"],
      (source) =>
        settleDecisionWorkItems(["pair"], (pair) =>
          runDecisionChoice({
            ...base,
            subject: `Synthetic ${source} ${pair}`,
            choices: ["same", "different"],
            allowNone: false,
          }),
        ),
    );
    expect(results).toEqual([
      {
        status: "fulfilled",
        value: [
          {
            status: "fulfilled",
            value: expect.objectContaining({ selectedIndex: 0 }),
          },
        ],
      },
      {
        status: "fulfilled",
        value: [
          {
            status: "fulfilled",
            value: expect.objectContaining({ selectedIndex: 0 }),
          },
        ],
      },
    ]);
    expect(sizes).toEqual([2]);
  });

  it("splits at the context bound without dropping questions", async () => {
    let count = 0;
    let calls = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const questions = body.questions ?? body.input.questions;
      const payload =
        body.questions !== undefined
          ? { state: body.input, questions: body.questions }
          : body.input;
      expect(
        new TextEncoder().encode(JSON.stringify(payload)).byteLength,
      ).toBeLessThanOrEqual(32_000);
      calls++;
      count += Object.keys(questions).length;
      return Response.json({
        answers: keyedC0Answers(Object.keys(questions)),
      });
    });
    const results = await runDecisionChoices(
      Array.from({ length: 5 }, (_, i) => ({
        ...base,
        subject: `${i} ${"x".repeat(12_000)}`,
        choices: ["one"],
        allowNone: false,
      })),
    );
    expect(results).toHaveLength(5);
    expect(count).toBe(5);
    expect(calls).toBe(3);
  });

  it("coalesces duplicate cold questions without a cache-lease deadlock", async () => {
    const fetch = vi.fn(async () => Response.json(answerFor("c0", { c0: 1 })));
    vi.stubGlobal("fetch", fetch);
    const input = {
      ...base,
      feature: FIELD_SUGGESTION_FEATURE,
      subject: `synthetic duplicate ${crypto.randomUUID()}`,
      choices: ["one"],
      allowNone: false,
    };
    const result = await runDecisionChoices([input, input]);
    expect(result.map((entry) => entry.selectedIndex)).toEqual([0, 0]);
    expect(result[0]).toEqual(result[1]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects incomplete batch answers and releases claims for a retry", async () => {
    const inputs = ["left", "right"].map((label) => ({
      ...base,
      feature: FIELD_SUGGESTION_FEATURE,
      subject: `${label} ${crypto.randomUUID()}`,
      choices: ["one"],
      allowNone: false,
    }));
    vi.stubGlobal("fetch", async () =>
      Response.json(answerFor("c0", { c0: 1 })),
    );
    await expect(runDecisionChoices(inputs)).rejects.toThrow(/question/);
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const questions = body.questions ?? body.input.questions;
      return Response.json({
        answers: keyedC0Answers(Object.keys(questions)),
      });
    });
    expect(
      (await runDecisionChoices(inputs)).map((result) => result.selectedIndex),
    ).toEqual([0, 0]);
  });

  it("bounds question counts and keeps sampled models in separate requests", async () => {
    const requests: { model: string; count: number }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const ids = Object.keys(body.questions ?? body.input.questions);
      requests.push({ model: body.model, count: ids.length });
      return Response.json({ answers: keyedC0Answers(ids) });
    });
    const inputs = Array.from({ length: 66 }, (_, index) => ({
      ...base,
      subject: `synthetic item ${index}`,
      choices: ["one"],
      allowNone: false,
      decisionModel: index === 65 ? VISION_DECISION_MODEL : DECISION_MODEL,
    }));
    expect(await runDecisionChoices(inputs)).toHaveLength(66);
    expect(
      requests
        .filter(({ model }) => model === DECISION_MODEL)
        .map(({ count }) => count),
    ).toEqual([64, 1]);
    expect(
      requests
        .filter(({ model }) => model === VISION_DECISION_MODEL)
        .map(({ count }) => count),
    ).toEqual([1]);
  });
});

describe("shared-image decision batches", () => {
  it("sends shared media once, preserves vision routing and reuses individual cache entries", async () => {
    const base64 = "AAAA".repeat(20_000);
    let count = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      count++;
      const { model, input } = JSON.parse(String(init?.body));
      expect(model).toBe(VISION_DECISION_MODEL);
      expect(input.images).toEqual([{ content_type: "image/png", base64 }]);
      expect(Object.keys(input.questions)).toHaveLength(2);
      return Response.json({
        answers: Object.fromEntries(
          Object.keys(input.questions).map((id) => [
            id,
            {
              type: "choice",
              choice: "c0",
              confidence: 0.9,
              probabilities: { c0: 0.9, none: 0.1 },
            },
          ]),
        ),
      });
    });
    const inputs = ["composition", "scope"].map((subject) => ({
      ...base,
      subject: `synthetic ${subject} ${crypto.randomUUID()}`,
      feature: FIELD_SUGGESTION_FEATURE,
      choices: ["one"],
      decisionModel: DECISION_MODEL,
      images: [{ content_type: "image/png" as const, base64 }],
    }));
    const results = await runDecisionChoices(inputs);
    expect(count).toBe(1);
    expect(await runDecisionChoice(inputs[1]!)).toEqual(results[1]);
    expect(count).toBe(1);
  });

  it("keeps different media and text questions in separate requests", async () => {
    const media: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const { input } = JSON.parse(String(init?.body));
      media.push(input.images ?? null);
      return Response.json({
        answers: Object.fromEntries(
          Object.keys(input.questions).map((id) => [
            id,
            {
              type: "choice",
              choice: "c0",
              confidence: 0.9,
              probabilities: { c0: 0.9, none: 0.1 },
            },
          ]),
        ),
      });
    });
    const make = (subject: string) => ({
      ...base,
      subject,
      choices: ["one"],
      decisionModel: VISION_DECISION_MODEL,
    });
    const results = await runDecisionChoices([
      { ...make("first"), images: ["data:image/png;base64,AAAA"] },
      { ...make("second"), images: ["data:image/png;base64,AQAA"] },
      make("text"),
    ]);
    expect(results).toHaveLength(3);
    expect(media).toHaveLength(3);
    expect(media).toContainEqual(["data:image/png;base64,AAAA"]);
    expect(media).toContainEqual(["data:image/png;base64,AQAA"]);
    expect(media).toContainEqual(null);
  });
});

describe("Clairic enum decision path", () => {
  it("keeps Clairic models selectable for decisions while preserving extraction role and existing defaults", async () => {
    const {
      AI_MODELS,
      DECISION_MODEL,
      VISION_DECISION_MODEL,
      supportedDecisionModelSchema,
      workersAiDecisionModelSchema,
    } = await import("@cubby/schemas/values/ai/models");
    const { fieldSuggestionsInput } = await import("@cubby/schemas/ai");

    for (const model of [
      EXTRACTION_MODEL,
      EXTRACTION_ESCALATION_MODEL,
    ] as const) {
      expect(AI_MODELS[model].role).toBe("extraction");
      expect(supportedDecisionModelSchema.safeParse(model).success).toBe(true);
      expect(workersAiDecisionModelSchema.safeParse(model).success).toBe(false);
      expect(
        fieldSuggestionsInput.safeParse({
          basisMode: "provided",
          entity: "expense",
          targets: ["spendingCategoryId"],
          basis: { name: "Synthetic item" },
          decisionModel: model,
        }).success,
      ).toBe(true);
      expect(
        decisionModelFor({
          feature: FIELD_SUGGESTION_FEATURE,
          subject: "Synthetic photo item",
          rules: "Choose one.",
          choices: ["Alpha", "Beta"],
          images: ["data:image/png;base64,AAAA"],
          decisionModel: model,
        }),
      ).toBe(model);
    }

    // Defaults remain unchanged when decisionModel is omitted.
    expect(
      decisionModelFor({
        feature: FIELD_SUGGESTION_FEATURE,
        subject: "Synthetic text item",
        rules: "Choose one.",
        choices: ["Alpha", "Beta"],
      }),
    ).toBe(DECISION_MODEL);
    expect(
      decisionModelFor({
        feature: FIELD_SUGGESTION_FEATURE,
        subject: "Synthetic image item",
        rules: "Choose one.",
        choices: ["Alpha", "Beta"],
        images: ["data:image/png;base64,AAAA"],
      }),
    ).toBe(VISION_DECISION_MODEL);
  });

  it.each([EXTRACTION_MODEL, EXTRACTION_ESCALATION_MODEL] as const)(
    "routes %s via enum extraction without Clef dispatch or fabricated confidence",
    async (decisionModel) => {
      const sent: { model: string; input: Record<string, unknown> }[] = [];
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as {
          model: string;
          input: Record<string, unknown>;
        };
        sent.push(payload);
        const state = String(payload.input.state);
        const value = state.includes("abstain")
          ? null
          : state.includes("high-p-null")
            ? "Home > Tools"
            : "Food > Pantry";
        const pNull =
          value === null ? 0.78 : state.includes("high-p-null") ? 0.65 : 0.01;
        return Response.json({
          result: {
            model:
              decisionModel === EXTRACTION_ESCALATION_MODEL
                ? "clairic-27b"
                : "clairic-flash",
            answers: {
              selection: {
                type: "enum",
                value,
                valid: true,
                complete: true,
                p_null: pNull,
                confidence: value === null ? pNull : 0.99,
              },
            },
            usage: { input_tokens: 340, output_tokens: 7 },
          },
        });
      });

      const onTokenUsage = vi.fn();
      const picked = await runDecisionChoice({
        ...base,
        decisionModel,
        subject: "Synthetic pantry jar",
        rules: "Choose one synthetic category.",
        choices: ["Home > Tools", "Food > Pantry"],
        images: ["data:image/png;base64,AAAA"],
        onTokenUsage,
      });

      expect(picked).toEqual({
        selectedIndex: 1,
        confidence: "low",
        probability: null,
        ranked: [],
      });
      expect(onTokenUsage).toHaveBeenCalledWith({
        inputTokens: 340,
        outputTokens: 7,
      });
      expect(sent[0]).toEqual({
        model: decisionModel,
        input: {
          state: "Synthetic pantry jar",
          images: ["data:image/png;base64,AAAA"],
          fields: {
            selection: {
              type: "enum",
              enum: ["Home > Tools", "Food > Pantry"],
              instructions: "Choose one synthetic category.",
              nullable: true,
            },
          },
        },
      });
      // Null and high p_null answers abstain with null probability and low confidence.
      const [abstained, thresholded] = await runDecisionChoices([
        {
          ...base,
          decisionModel,
          subject: "Synthetic abstain case",
          rules: "Choose one synthetic category.",
          choices: ["Home > Tools", "Food > Pantry"],
        },
        {
          ...base,
          decisionModel,
          subject: "Synthetic high-p-null case",
          rules: "Choose one synthetic category.",
          choices: ["Home > Tools", "Food > Pantry"],
        },
      ]);
      expect(abstained).toEqual({
        selectedIndex: null,
        confidence: "low",
        probability: null,
        ranked: [],
      });
      expect(thresholded).toEqual({
        selectedIndex: null,
        confidence: "low",
        probability: null,
        ranked: [],
      });
      for (const subject of [
        "Synthetic abstain case",
        "Synthetic high-p-null case",
      ]) {
        await expect(
          runDecisionChoice({
            ...base,
            decisionModel,
            subject,
            rules: "Choose one synthetic category.",
            choices: ["Home > Tools", "Food > Pantry"],
            allowNone: false,
          }),
        ).rejects.toThrow("Clairic abstained from an exhaustive choice.");
        expect(sent.at(-1)?.input).toMatchObject({
          fields: { selection: { nullable: false } },
        });
      }
    },
  );

  it.each([EXTRACTION_MODEL, EXTRACTION_ESCALATION_MODEL] as const)(
    "refuses included-only %s before gateway transmission and reuses extraction response cache",
    async (decisionModel) => {
      const send = vi.fn(async () =>
        Response.json({
          result: {
            answers: {
              selection: {
                type: "enum",
                value: "Beta",
                valid: true,
                complete: true,
                p_null: 0.01,
                confidence: 0.96,
              },
            },
            usage: { input_tokens: 150, output_tokens: 4 },
          },
        }),
      );
      vi.stubGlobal("fetch", send);

      await expect(
        runDecisionChoice({
          ...base,
          decisionModel,
          choices: ["Alpha", "Beta"],
          usage: { ...base.usage, funding: "included" },
        }),
      ).rejects.toMatchObject({ reason: "ai_funding_window" });
      expect(send).not.toHaveBeenCalled();

      const cachedInput = {
        ...base,
        feature: FIELD_SUGGESTION_FEATURE,
        decisionModel,
        subject: `Synthetic cached clairic ${crypto.randomUUID()}`,
        choices: ["Alpha", "Beta"],
      };
      const first = await runDecisionChoice(cachedInput);
      const second = await runDecisionChoice(cachedInput);
      expect(first).toEqual({
        selectedIndex: 1,
        confidence: "low",
        probability: null,
        ranked: [],
      });
      expect(second).toEqual(first);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects out-of-enum Clairic answers and refuses DecisionPort with Clairic", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        answers: {
          selection: {
            type: "enum",
            value: "Outside Choice",
            valid: true,
            p_null: 0.01,
            confidence: 0.99,
          },
        },
      }),
    );
    await expect(
      runDecisionChoice({
        ...base,
        decisionModel: EXTRACTION_MODEL,
        choices: ["Alpha", "Beta"],
      }),
    ).rejects.toThrow(/Clairic returned/);

    await expect(
      runDecisionChoice({
        ...base,
        decisionModel: EXTRACTION_MODEL,
        choices: ["Alpha", "Beta"],
        port: decisionPortFor("c0", { c0: 0.9, none: 0.1 }),
      }),
    ).rejects.toThrow(/does not use DecisionPort/);
  });
});

describe("unified text decision ladder", () => {
  const unpinned = { ...base, decisionModel: undefined };

  it("walks Gemini -> OpenAI Decisions -> Jev on funding refusals and reports the answering model", async () => {
    const modelsSeen: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const model = String(body.model);
      modelsSeen.push(model);
      if (String(url).includes("/google-ai-studio/")) {
        return new Response(
          '{"error":{"message":"Your prepayment credits are depleted."}}',
          { status: 402 },
        );
      }
      if (String(url).includes("/openai/")) {
        return new Response('{"error":{"code":"credit_balance_exhausted"}}', {
          status: 429,
        });
      }
      return Response.json({
        state: "Completed",
        result: answerFor("c1", { c0: 0.05, c1: 0.9, none: 0.05 }),
      });
    });
    const answered: string[] = [];
    const usageAnswered: string[] = [];
    const result = await runDecisionChoice({
      ...unpinned,
      subject: `synthetic fallback ${crypto.randomUUID()}`,
      choices: ["red", "blue"],
      onAnswered: (model) => answered.push(model),
      usage: {
        ...unpinned.usage,
        onDecisionAnswered: (model) => usageAnswered.push(model),
      },
    });
    expect(result.selectedIndex).toBe(1);
    expect(modelsSeen).toEqual([
      INCLUDED_DECISION_MODEL,
      FAST_MODEL,
      TYPESAFE_DECISION_MODEL,
    ]);
    expect(answered).toEqual([TYPESAFE_DECISION_MODEL]);
    expect(usageAnswered).toEqual([TYPESAFE_DECISION_MODEL]);
  });

  it("caps funding: 'included' text decisions after OpenAI Decisions without calling Jev", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      if (String(url).includes("/google-ai-studio/")) {
        return new Response(
          '{"error":{"message":"Your prepayment credits are depleted."}}',
          { status: 402 },
        );
      }
      return new Response('{"error":{"code":"credit_balance_exhausted"}}', {
        status: 429,
      });
    });
    await expect(
      runDecisionChoice({
        ...unpinned,
        subject: `synthetic included cap ${crypto.randomUUID()}`,
        choices: ["red", "blue"],
        usage: { ...unpinned.usage, funding: "included" },
      }),
    ).rejects.toMatchObject({ reason: "ai_funding_window" });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/google-ai-studio/");
    expect(urls[1]).toContain("/openai/decisions");
  });

  it("preserves the primary funding retry when a fallback rung is misconfigured", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("/google-ai-studio/")) {
        return new Response(
          '{"error":{"message":"Your prepayment credits are depleted."}}',
          { status: 402 },
        );
      }
      return new Response(
        "Provider 'openai' has no BYOK credential named 'subscriber-credit'.",
        { status: 400 },
      );
    });
    await expect(
      runDecisionChoice({
        ...unpinned,
        subject: `synthetic config after funding ${crypto.randomUUID()}`,
        choices: ["red", "blue"],
        usage: { ...unpinned.usage, funding: "included" },
      }),
    ).rejects.toMatchObject({ reason: "ai_funding_window" });
  });

  it("batches funding-refused questions together in a fresh fallback wave", async () => {
    const waves: Array<{ url: string; count: number }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const count = Array.isArray(body.questions)
        ? body.questions.length
        : Object.keys(body.questions ?? body.input.questions).length;
      waves.push({ url: String(url), count });
      if (String(url).includes("/google-ai-studio/")) {
        return new Response(
          '{"error":{"message":"Your prepayment credits are depleted."}}',
          { status: 402 },
        );
      }
      return Response.json({
        answers: body.questions.map((question: { name: string }) => ({
          name: question.name,
          type: "choice",
          choice: "c0",
          confidence: 0.95,
          probabilities: [
            { value: "c0", probability: 0.95 },
            { value: "c1", probability: 0.05 },
          ],
        })),
        usage: { input_tokens: 100, output_tokens: 0 },
      });
    });
    const answered: string[] = [];
    const results = await runDecisionChoices(
      ["alpha", "beta"].map((label) => ({
        ...unpinned,
        subject: `synthetic wave ${label} ${crypto.randomUUID()}`,
        choices: ["one", "two"],
        allowNone: false,
        onAnswered: (model) => answered.push(model),
      })),
    );
    expect(results.map((r) => r.selectedIndex)).toEqual([0, 0]);
    expect(answered).toEqual([CHAT_CLASSIFIER_MODEL, CHAT_CLASSIFIER_MODEL]);
    expect(waves).toEqual([
      {
        url: expect.stringContaining("/google-ai-studio/v1beta/decisions"),
        count: 2,
      },
      {
        url: expect.stringContaining("/openai/decisions"),
        count: 2,
      },
    ]);
  });

  it("checks beforeIncludedRequest before every credit rung in the decision ladder", async () => {
    let checks = 0;
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return new Response(
        '{"error":{"message":"Your prepayment credits are depleted."}}',
        { status: 402 },
      );
    });
    await expect(
      runDecisionChoice({
        ...unpinned,
        subject: `synthetic preflight ${crypto.randomUUID()}`,
        choices: ["red", "blue"],
        usage: {
          ...unpinned.usage,
          funding: "included",
          beforeIncludedRequest: async () => {
            checks += 1;
            if (checks === 2) throw new Error("Synthetic superseded");
          },
        },
      }),
    ).rejects.toThrow("Synthetic superseded");
    expect(checks).toBe(2);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/google-ai-studio/");
  });

  it("rejects a stored Jev direct Answer when a caller only allows included models", async () => {
    const storedJev = {
      id: "00000000-0000-4000-8000-000000000099",
      output: {
        value: {
          selectedIndex: 0,
          confidence: "high",
          probability: 0.9,
          ranked: [{ index: 0, probability: 0.9 }],
        },
        model: TYPESAFE_DECISION_MODEL,
      },
    };
    const readSpy = vi
      .spyOn(modelAnswer, "readNewestAnswer")
      .mockResolvedValue(fromPartial(storedJev));
    const insertSpy = vi
      .spyOn(modelAnswer, "insertAnswer")
      .mockResolvedValue(true);
    const usageSpy = vi
      .spyOn(usageModule, "recordFeatureUsage")
      .mockResolvedValue(undefined);
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return Response.json(answerFor("c1", { c0: 0.1, c1: 0.9, none: 0 }));
    });
    try {
      const db = fromPartial<Database>({});
      // An unrestricted ladder accepts the stored Jev fallback answer without calling upstream.
      const unrestricted = await runDecisionChoice({
        ...unpinned,
        subject: "synthetic direct answer",
        choices: ["red", "blue"],
        usage: { ...unpinned.usage, db },
      });
      expect(unrestricted.selectedIndex).toBe(0);
      expect(urls).toHaveLength(0);

      // An included-only or Gemini-pinned caller rejects the Jev answer and asks Gemini.
      const included = await runDecisionChoice({
        ...unpinned,
        subject: "synthetic direct answer",
        choices: ["red", "blue"],
        usage: { ...unpinned.usage, db, funding: "included" },
      });
      expect(included.selectedIndex).toBe(1);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain("/google-ai-studio/v1beta/decisions");
      expect(insertSpy).toHaveBeenCalledOnce();
    } finally {
      readSpy.mockRestore();
      insertSpy.mockRestore();
      usageSpy.mockRestore();
    }
  });
});
