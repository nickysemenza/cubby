import {
  CHAT_PROVIDERS,
  DECISION_MODEL,
  DEFAULT_EMBEDDING_MODEL,
  getChatModelConfig,
} from "@cubby/schemas/values/ai/models";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vite-plus/test";

import { aiBudgetWindow } from "~/server/ai/budget-window";
import {
  classifyFundingRefusal,
  paidFundingRefusal,
} from "~/server/ai/funding-refusal";

const CREDIT = "subscriber-credit:anthropic";
const SIX_HOURS = 6 * 60 * 60_000;
const CONSOLE_LIMIT =
  '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2099-11-01 at 00:00 UTC."}}';
const NAMED_UNTIL = Date.parse("2099-11-01T00:00:00Z");
const LOW_BALANCE =
  '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}';
const LOW_BALANCE_MESSAGE =
  "Your credit balance is too low to access the Anthropic API.";
const LOW_BALANCE_REASON = JSON.stringify({
  error: { type: "invalid_request_error", message: LOW_BALANCE_MESSAGE },
});
const egressRequest = (
  headers: Record<string, string>,
  options?: { stream?: boolean; requestTimeoutMs?: number },
) =>
  new Request("https://gateway.internal/egress", {
    method: "POST",
    body: JSON.stringify({
      provider: "anthropic",
      endpoint: "v1/messages",
      query: {
        model: CHAT_PROVIDERS.anthropic.models.standard,
        messages: [],
        thinking: { type: "adaptive" },
        stream: options?.stream,
      },
      headers,
      controls: {
        requestTimeoutMs: options?.requestTimeoutMs,
        metadata: {
          environment: "production",
          feature: "synthetic",
          operation: "synthetic",
        },
      },
    }),
  });
const creditRequest = (options?: Parameters<typeof egressRequest>[1]) =>
  egressRequest(
    {
      "cf-aig-byok-alias": "subscriber-credit",
      "cf-aig-no-wholesale": "true",
    },
    options,
  );

// Failure modes: every request re-tries a Console-refused credit key (seconds
// of latency each); the refusal outlives Anthropic's named date or never
// expires without one; Cubby's own window stop is mistaken for Anthropic's;
// no request ever probes the key again; reset leaves it refused; unified
// traffic is refused with it.
describe("Claude credit refusal", () => {
  it("refuses missing gateway configuration before admitting credit work", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, "env", {
        value: { AI_GATEWAY_API_KEY: "" },
      });
      const upstream = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected request"));
      try {
        const response = await instance.fetch(creditRequest());
        expect(response.status).toBe(401);
        expect(upstream).not.toHaveBeenCalled();
      } finally {
        upstream.mockRestore();
      }
    });
  });

  it("records a Console limit until its named date and refuses later credit requests without calling Anthropic", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, "env", {
        value: { AI_GATEWAY_API_KEY: "synthetic-gateway-token" },
      });
      const upstream = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(CONSOLE_LIMIT, { status: 400 }))
        .mockResolvedValue(new Response("synthetic unified response"));
      try {
        const first = await instance.fetch(creditRequest());
        expect(first.status).toBe(400);
        expect(await first.text()).toBe(CONSOLE_LIMIT);
        expect((await instance.fundingRefusals()).credit).toEqual({
          until: NAMED_UNTIL,
          reason: CONSOLE_LIMIT,
        });

        const refused = await instance.fetch(creditRequest());
        const body = await refused.text();
        expect(upstream).toHaveBeenCalledTimes(1);
        expect(refused.status).toBe(400);
        expect(refused.headers.get("x-cubby-admission-wait")).toBeNull();
        expect(body).toContain("cubby_credit_refused");
        expect(body).toContain("2099-11-01T00:00:00.000Z");
        expect(body).toContain("You have reached your specified API usage");
        expect(
          classifyFundingRefusal({
            status: 400,
            text: body,
            funding: "subscriber_credit",
          }),
        ).toMatchObject({ kind: "credit_exhausted", local: true });

        const paid = await instance.fetch(egressRequest({}));
        expect(await paid.text()).toBe("synthetic unified response");
        expect(upstream).toHaveBeenCalledTimes(2);
        expect(
          new Headers(upstream.mock.calls[1]?.[1]?.headers).has(
            "cf-aig-byok-alias",
          ),
        ).toBe(false);
      } finally {
        upstream.mockRestore();
      }
    });
  });

  // A probe can answer 200 and still end its stream in a credit refusal.
  it("settles a streamed probe's hold when its stream ends", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, "env", {
        value: { AI_GATEWAY_API_KEY: "synthetic-gateway-token" },
      });
      const stream = (last: string) =>
        new Response(
          `event: message_start\ndata: {"type":"message_start"}\n\n${last}`,
          { headers: { "content-type": "text/event-stream" } },
        );
      const refusedFrame = `event: error\ndata: ${LOW_BALANCE}\n\n`;
      const upstream = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(stream(refusedFrame))
        .mockResolvedValueOnce(
          stream('data: {"choices":[]}\n\ndata: [DONE]\n\n'),
        );
      try {
        const probe = async () => {
          // Recorded last window, so this window's request probes it.
          await instance.noteFundingResponse(
            "credit",
            400,
            CONSOLE_LIMIT,
            Date.now() - SIX_HOURS,
          );
          const response = await instance.fetch(creditRequest());
          expect(response.status).toBe(200);
          await response.text();
        };
        await probe();
        expect((await instance.fundingRefusals()).credit).toEqual({
          until: aiBudgetWindow().end.getTime(),
          reason: LOW_BALANCE_REASON,
        });
        await probe();
        expect((await instance.fundingRefusals()).credit).toBeNull();
        expect(upstream).toHaveBeenCalledTimes(2);
      } finally {
        upstream.mockRestore();
      }
    });
  });

  it.each([
    {
      contentType: "text/event-stream",
      wire: `data: {"type":"response.failed","response":{"error":{"message":"${LOW_BALANCE_MESSAGE}"},"output":["Synthetic private output"]}}\n\ndata: [DONE]\n\n`,
      refused: true,
    },
    {
      contentType: "TEXT/EVENT-STREAM; charset=utf-8",
      wire: `data: {"response":{"error":{"message":"${LOW_BALANCE_MESSAGE}"},"output":["Synthetic private output"]}}\r\r`,
      refused: true,
    },
    {
      contentType: "application/json",
      wire: `data: ${LOW_BALANCE}\n\n`,
      refused: true,
    },
    {
      contentType: "",
      wire: `data: ${LOW_BALANCE}\n\n`,
      refused: true,
    },
    {
      contentType: "text/event-stream",
      wire: `data: {"type":"error","error":{"message":"${"x".repeat(20_000)}"}}\n\ndata: [DONE]\n\n`,
      refused: false,
    },
    {
      contentType: "text/event-stream",
      wire: 'data: {"type":"message_start"}\n\ndata: {"type":"error"',
      refused: false,
    },
  ])(
    "settles a probe only from complete SSE evidence ($contentType, $refused)",
    async ({ contentType, wire, refused }) => {
      const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance) => {
        Object.defineProperty(instance, "env", {
          value: { AI_GATEWAY_API_KEY: "synthetic-gateway-token" },
        });
        const upstream = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(async () => {
            const bytes = new TextEncoder().encode(wire);
            let offset = 0;
            const response = new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (offset >= bytes.length) return controller.close();
                  controller.enqueue(bytes.subarray(offset, offset + 127));
                  offset += 127;
                },
              }),
              { headers: contentType ? { "content-type": contentType } : {} },
            );
            return response;
          });
        try {
          await instance.noteFundingResponse(
            "credit",
            400,
            CONSOLE_LIMIT,
            Date.now() - SIX_HOURS,
          );
          const response = await instance.fetch(
            creditRequest({ stream: !contentType.startsWith("TEXT/") }),
          );
          expect((await instance.fundingRefusals()).credit?.reason).toBe(
            CONSOLE_LIMIT,
          );
          expect(await response.text()).toBe(wire);
          const hold = (await instance.fundingRefusals()).credit;
          expect(hold?.reason).toContain(
            refused ? "credit balance is too low" : CONSOLE_LIMIT,
          );
          expect(hold?.reason).not.toContain("Synthetic private output");
        } finally {
          upstream.mockRestore();
        }
      });
    },
  );

  it("errors a stream truncated by the deadline and releases its permit", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, "env", {
        value: { AI_GATEWAY_API_KEY: "synthetic-gateway-token" },
      });
      const cancel = vi.fn();
      const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'data: {"type":"message_start"}\n\n',
                  ),
                );
              },
              cancel,
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      try {
        const response = await instance.fetch(
          egressRequest(
            {},
            {
              stream: true,
              requestTimeoutMs: 100,
            },
          ),
        );
        const body = response.body!.getReader();
        expect((await body.read()).done).toBe(false);
        await expect(body.read()).rejects.toThrow(
          "AI Gateway egress deadline exceeded",
        );
        expect(cancel).toHaveBeenCalledOnce();
        for (let i = 0; i < 4; i++)
          expect((await instance.admit("unified")).kind).toBe("admitted");
      } finally {
        upstream.mockRestore();
      }
    });
  });

  it.each([
    { provider: "anthropic", source: "credit", status: 400, body: LOW_BALANCE },
    {
      provider: "openai",
      source: "openaiCredit",
      status: 429,
      body: '{"error":{"code":"credit_balance_exhausted"}}',
    },
    {
      provider: "google-ai-studio",
      source: "googleCredit",
      status: 402,
      body: '{"error":{"code":402,"message":"Your prepayment credits are depleted."}}',
    },
  ] as const)(
    "holds a $provider refusal independently until the window ends",
    async ({ provider, source, status, body }) => {
      const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
      const now = Date.parse("2099-10-01T02:00:00Z");
      const bucket = `subscriber-credit:${provider}`;
      await stub.noteFundingResponse(source, status, body, now);
      expect((await stub.admit("unified", now)).kind).toBe("admitted");
      const end = aiBudgetWindow(new Date(now)).end.getTime();
      expect(await stub.fundingRefusals(now)).toEqual({
        credit: null,
        openaiCredit: null,
        googleCredit: null,
        paid: null,
        [source]: { until: end, reason: body },
      });
      // Reopen populated storage with the v0 ledger: v1 must name receipts without replaying DDL.
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          "ALTER TABLE __drizzle_migrations DROP COLUMN name",
        );
        state.storage.sql.exec(
          "ALTER TABLE __drizzle_migrations DROP COLUMN applied_at",
        );
        state.storage.sql.exec(
          "UPDATE __drizzle_migrations SET created_at = created_at + 123",
        );
      });
      await evictDurableObject(stub);
      expect(await stub.admit(bucket, end - 1)).toMatchObject({
        kind: "refused",
        until: end,
      });
      expect((await stub.admit(bucket, end)).kind).toBe("admitted");
      expect((await stub.fundingRefusals(end))[source]).toBeNull();
    },
  );

  it("retains only a generic funding refusal for a private request", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.parse("2099-10-01T02:00:00Z");
    await stub.noteFundingResponse(
      "openaiCredit",
      400,
      JSON.stringify({
        error: {
          code: "credit_balance_exhausted",
          message: "Synthetic private request",
        },
      }),
      now,
      undefined,
      true,
    );

    expect((await stub.fundingRefusals(now)).openaiCredit).toEqual({
      until: aiBudgetWindow(new Date(now)).end.getTime(),
      reason: "Provider credit is unavailable.",
    });
  });

  it("never records a non-funding failure", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    await stub.noteFundingResponse(
      "credit",
      400,
      "tool_choice is invalid",
      now,
    );
    expect((await stub.fundingRefusals(now)).credit).toBeNull();
    expect((await stub.admit(CREDIT, now)).kind).toBe("admitted");
  });

  it("lets exactly one probe through per window and clears on its success", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.parse("2099-10-01T02:00:00Z");
    await stub.noteFundingResponse("credit", 400, CONSOLE_LIMIT, now);
    expect((await stub.admit(CREDIT, now + 1)).kind).toBe("refused");
    const next = aiBudgetWindow(new Date(now)).end.getTime();
    const probe = await stub.admit(CREDIT, next + 1);
    expect(probe.kind).toBe("admitted");
    expect((await stub.admit(CREDIT, next + 2)).kind).toBe("refused");
    if (probe.kind === "admitted")
      await stub.finish(probe.token, 400, null, next + 3);
    // Refused again: re-recorded, and the window's probe stays spent.
    await stub.noteFundingResponse("credit", 400, CONSOLE_LIMIT, next + 3);
    expect((await stub.admit(CREDIT, next + 4)).kind).toBe("refused");
    const later = await stub.admit(CREDIT, next + SIX_HOURS);
    expect(later.kind).toBe("admitted");
    await stub.noteFundingResponse("credit", 200, "", next + SIX_HOURS + 1);
    expect(
      (await stub.fundingRefusals(next + SIX_HOURS + 1)).credit,
    ).toBeNull();
    expect((await stub.admit(CREDIT, next + SIX_HOURS + 2)).kind).toBe(
      "admitted",
    );
  });

  it("clears on reset and never refuses unified traffic", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    await stub.noteFundingResponse("credit", 400, CONSOLE_LIMIT, now);
    expect((await stub.admit("unified", now)).kind).toBe("admitted");
    expect((await stub.admit(CREDIT, now)).kind).toBe("refused");
    await stub.resetFundingRefusal();
    expect((await stub.fundingRefusals(now)).credit).toBeNull();
    expect((await stub.admit(CREDIT, now)).kind).toBe("admitted");
  });
});

const GATEWAY_EMPTY =
  '{"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"}';

// Regression: an empty gateway balance refused every paid call while Settings
// said Paid was "within budget", because only credit refusals were recorded.
describe("paid gateway refusal", () => {
  it("records an empty balance, refuses paid calls without calling the gateway, and clears only on its own reset", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, "env", {
        value: { AI_GATEWAY_API_KEY: "synthetic-gateway-token" },
      });
      const upstream = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(GATEWAY_EMPTY, { status: 403 }))
        .mockImplementation(async () => new Response("synthetic response"));
      try {
        const first = await instance.fetch(egressRequest({}));
        expect(first.status).toBe(403);
        expect(await first.text()).toBe(GATEWAY_EMPTY);
        expect((await instance.fundingRefusals()).paid).toEqual({
          until: aiBudgetWindow(new Date()).end.getTime(),
          reason: GATEWAY_EMPTY,
        });

        const refused = await instance.fetch(egressRequest({}));
        expect(upstream).toHaveBeenCalledTimes(1);
        expect(refused.status).toBe(402);
        expect(paidFundingRefusal(await refused.text())).toMatchObject({
          kind: "gateway_balance_empty",
        });

        // Credit is a separate source and still reaches the provider.
        const credit = await instance.fetch(creditRequest());
        expect(await credit.text()).toBe("synthetic response");
        expect(upstream).toHaveBeenCalledTimes(2);

        await instance.resetFundingRefusal("credit");
        expect((await instance.fundingRefusals()).paid).not.toBeNull();
        await instance.resetFundingRefusal("paid");
        expect((await instance.fundingRefusals()).paid).toBeNull();
        const probe = await instance.fetch(egressRequest({}));
        expect(await probe.text()).toBe("synthetic response");
        expect(upstream).toHaveBeenCalledTimes(3);
      } finally {
        upstream.mockRestore();
      }
    });
  });

  it("clears on a paid success and ignores non-funding failures", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    await stub.noteFundingResponse(
      "paid",
      403,
      '{"error":"synthetic forbidden"}',
      now,
    );
    // One provider's missing credential leaves the other paid providers usable.
    await stub.noteFundingResponse(
      "paid",
      400,
      "Provider 'openai' has no BYOK credential named 'default'.",
      now,
    );
    expect((await stub.fundingRefusals(now)).paid).toBeNull();
    await stub.noteFundingResponse("paid", 403, GATEWAY_EMPTY, now);
    expect((await stub.admit("unified", now + 1, "paid:gateway")).kind).toBe(
      "refused",
    );
    // Unified traffic without the paid gate (Workers AI) is unaffected.
    expect((await stub.admit("unified", now + 1)).kind).toBe("admitted");
    await stub.noteFundingResponse("paid", 200, "", now + 2);
    expect((await stub.fundingRefusals(now + 2)).paid).toBeNull();
  });
});

// Regression: a credit request in flight across "Retry Claude credit now"
// re-recorded the refusal it had cleared; an older success cleared a newer
// refusal; and long refusal bodies lost their tail.
describe("credit refusal observations", () => {
  it("ignores a response admitted before the latest reset", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    const inFlight = await stub.admit(CREDIT, now);
    if (inFlight.kind !== "admitted") throw new Error("Expected admission");
    await stub.resetFundingRefusal();
    await stub.noteFundingResponse(
      "credit",
      400,
      CONSOLE_LIMIT,
      now + 1,
      inFlight.epoch,
    );
    expect((await stub.fundingRefusals(now + 1)).credit).toBeNull();
  });

  it("keeps a refusal recorded after an older request was admitted", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    const older = await stub.admit(CREDIT, now);
    const newer = await stub.admit(CREDIT, now);
    if (older.kind !== "admitted" || newer.kind !== "admitted")
      throw new Error("Expected admissions");
    await stub.noteFundingResponse(
      "credit",
      400,
      CONSOLE_LIMIT,
      now + 1,
      newer.epoch,
    );
    await stub.noteFundingResponse("credit", 200, "", now + 2, older.epoch);
    expect((await stub.fundingRefusals(now + 2)).credit).not.toBeNull();
  });

  it("retains the whole refusal body and reads its date past 4 KB", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.parse("2099-10-01T02:00:00Z");
    const body = `${"x".repeat(5_000)} ${CONSOLE_LIMIT}`;
    await stub.noteFundingResponse("credit", 400, body, now);
    const refusal = (await stub.fundingRefusals(now)).credit;
    expect(refusal).toEqual({ until: NAMED_UNTIL, reason: body });
  });
});

// A shared gateway window must survive different stubs and release capacity on cancellation.
describe("shared Gateway admission", () => {
  it("keeps subscriber-credit cooldown from delaying unified fallback", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    const credit = await stub.admit("subscriber-credit:anthropic", now);
    expect(credit.kind).toBe("admitted");
    if (credit.kind !== "admitted") throw new Error("Credit admission refused");
    await stub.finish(credit.token, 429, "60", now);
    expect(await stub.admit("subscriber-credit:anthropic", now + 1)).toEqual({
      kind: "wait",
      until: now + 60_000,
      providerRateLimit: true,
    });
    const unified = await stub.admit("unified", now + 1);
    expect(unified.kind).toBe("admitted");
    if (unified.kind === "admitted")
      await stub.finish(unified.token, 200, null, now + 1);
  });

  it("shares the aggregate budget and cooldown across callers without spending capacity on a refusal", async () => {
    const name = crypto.randomUUID();
    const first = env.AI_GATEWAY_EGRESS.getByName(name);
    const second = env.AI_GATEWAY_EGRESS.getByName(name);
    const now = Date.now();
    const tokens: string[] = [];
    for (let i = 0; i < 64; i++) {
      const admitted = await first.admit("unified", now);
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted") tokens.push(admitted.token);
    }
    expect(await second.admit("unified", now)).toMatchObject({ kind: "wait" });
    expect((await second.admit(CREDIT, now)).kind).toBe("admitted");
    await second.finish(tokens[0]!, 429, "60", now);
    expect(await first.admit("unified", now + 1)).toMatchObject({
      kind: "wait",
      until: now + 60_000,
      providerRateLimit: true,
    });
    for (const token of tokens.slice(1))
      await first.finish(token, 200, null, now);
    expect((await second.admit("unified", now + 60_001)).kind).toBe("admitted");
  });
  // Capacity evidence counts actual requests, independently of how many
  // questions the shared decision runner consolidates into each request.
  it("admits 180 starts within a minute with ten-second model latency", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    let starts = 0;
    const refusals: Awaited<ReturnType<typeof stub.admit>>[] = [];
    for (let elapsed = 0; elapsed < 60_000; elapsed += 10_000) {
      const tokens: string[] = [];
      for (let request = 0; request < 64; request++) {
        const admission = await stub.admit("unified", now + elapsed);
        if (admission.kind === "admitted") tokens.push(admission.token);
        else {
          refusals.push(admission);
          break;
        }
      }
      starts += tokens.length;
      for (const token of tokens)
        await stub.finish(token, 200, null, now + elapsed + 10_000);
    }
    for (const refusal of refusals)
      expect(refusal).toEqual({ kind: "wait", until: now + 60_000 });
    expect(starts).toBe(180);
    expect(await stub.admit("unified", now + 59_999)).toEqual({
      kind: "wait",
      until: now + 60_000,
    });
    expect((await stub.admit("unified", now + 60_000)).kind).toBe("admitted");
  });

  it("refuses request 181 across independent stubs until the rolling window expires", async () => {
    const name = crypto.randomUUID();
    const now = Date.now();
    for (let i = 0; i < 180; i++) {
      const stub = env.AI_GATEWAY_EGRESS.getByName(name);
      const admitted = await stub.admit("unified", now);
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted")
        await stub.finish(admitted.token, 200, null, now);
    }
    const stub = env.AI_GATEWAY_EGRESS.getByName(name);
    expect(await stub.admit("unified", now + 59_999)).toEqual({
      kind: "wait",
      until: now + 60_000,
    });
    expect((await stub.admit("unified", now + 60_000)).kind).toBe("admitted");
  });

  it("forwards provider headers and releases the durable permit when a stream completes or cancellation rejects", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      const calls: Request[] = [];
      let failCancel = false;
      let cancellationFailed = false;
      const runtime = { AI_GATEWAY_API_KEY: "synthetic-gateway-key" };
      Object.defineProperty(instance, "env", {
        value: runtime,
      });
      const upstream = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          calls.push(new Request(input, init));
          return new Response(
            failCancel
              ? new ReadableStream({
                  start(controller) {
                    controller.enqueue(new Uint8Array([1]));
                  },
                  cancel() {
                    cancellationFailed = true;
                    throw new Error("Synthetic upstream cancellation failure");
                  },
                })
              : "synthetic response",
          );
        });
      const request = () =>
        egressRequest({ "anthropic-version": "2023-06-01" });
      try {
        expect(await (await instance.fetch(request())).text()).toBe(
          "synthetic response",
        );
        expect(calls[0]?.url).toMatch(/\/ai\/v1\/messages$/);
        expect(calls[0]?.headers.get("anthropic-version")).toBe("2023-06-01");
        expect(calls[0]?.headers.get("authorization")).toBe(
          "Bearer synthetic-gateway-key",
        );
        expect(calls[0]?.headers.has("cf-aig-authorization")).toBe(false);
        expect(calls[0]?.headers.get("cf-aig-gateway-id")).toBe("cubby");
        expect(await calls[0]?.json()).toEqual({
          model: getChatModelConfig(CHAT_PROVIDERS.anthropic.models.standard)
            .unifiedModelId,
          messages: [],
          thinking: { type: "adaptive" },
        });
        expect(calls[0]?.headers.has("cf-aig-byok-alias")).toBe(false);
        expect(calls[0]?.headers.has("cf-aig-no-wholesale")).toBe(false);
        failCancel = true;
        const response = await instance.fetch(request());
        await Promise.allSettled([
          response.body!.cancel("synthetic cancellation"),
        ]);
        expect(cancellationFailed).toBe(true);
        runtime.AI_GATEWAY_API_KEY = "";
        await expect(instance.fetch(request())).rejects.toThrow(
          "Paid third-party AI requires the AI Gateway token",
        );
        for (let i = 0; i < 4; i++)
          expect((await instance.admit("unified")).kind).toBe("admitted");
      } finally {
        upstream.mockRestore();
      }
    });
  });
});

describe("Jev BYOK egress", () => {
  it("uses stored TypeSafe credentials without consuming Unified Billing or inheriting its cooldown", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, "env", {
        value: { AI_GATEWAY_API_KEY: "synthetic-gateway-key" },
      });
      const unified = await instance.admit("unified");
      expect(unified.kind).toBe("admitted");
      if (unified.kind !== "admitted") throw new Error("Expected permit");
      await instance.finish(unified.token, 429, "60");
      const upstream = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response('{"answers":{}}'));
      try {
        const request = new Request("https://gateway.internal/egress", {
          method: "POST",
          body: JSON.stringify({
            provider: "workers-ai",
            endpoint: `run/${DECISION_MODEL}`,
            query: { state: "synthetic", questions: {} },
            controls: {
              metadata: {
                environment: "production",
                feature: "field-suggestion",
                operation: "synthetic",
              },
            },
          }),
        });
        const response = await instance.fetch(request);
        expect(response.status).toBe(200);
        await response.text();
        expect(upstream).toHaveBeenCalledOnce();
        expect(upstream.mock.calls[0]?.[0]).toEqual(
          expect.stringMatching(/\/ai\/run$/),
        );
        const init = upstream.mock.calls[0]?.[1];
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer synthetic-gateway-key",
        );
        expect(new Headers(init?.headers).get("cf-aig-no-wholesale")).toBe(
          "true",
        );
        expect(JSON.parse(String(init?.body))).toEqual({
          model: DECISION_MODEL,
          input: { state: "synthetic", questions: {} },
        });
        expect((await instance.admit("unified")).kind).toBe("wait");
      } finally {
        upstream.mockRestore();
      }
    });
  });

  it("admits Jev bursts without speculative caps and shares only its provider cooldown", async () => {
    const name = crypto.randomUUID();
    const first = env.AI_GATEWAY_EGRESS.getByName(name);
    const second = env.AI_GATEWAY_EGRESS.getByName(name);
    const now = Date.now();
    const permits: string[] = [];
    for (let index = 0; index < 80; index++) {
      const admitted = await first.admit("byok:typesafe", now);
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted") permits.push(admitted.token);
    }
    await first.finish(permits[0]!, 429, "2", now);
    expect(await second.admit("byok:typesafe", now + 1)).toEqual({
      kind: "wait",
      until: now + 2_000,
      providerRateLimit: true,
    });
    expect((await second.admit("unified", now + 1)).kind).toBe("admitted");
    // Finishing an older success must not erase a later provider cooldown.
    await second.finish(permits[1]!, 200, null, now + 1);
    expect((await first.admit("byok:typesafe", now + 1)).kind).toBe("wait");
    expect((await first.admit("byok:typesafe", now + 2_000)).kind).toBe(
      "admitted",
    );
  });
});

describe("interactive priority admission lane", () => {
  it("admits interactive requests immediately when background in-flight and window slots are saturated", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();
    const backgroundTokens: string[] = [];

    // Saturate all 64 background in-flight slots.
    for (let i = 0; i < 64; i++) {
      const admitted = await stub.admit(
        "unified",
        now,
        undefined,
        "background",
      );
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted") backgroundTokens.push(admitted.token);
    }
    expect(
      await stub.admit("unified", now, undefined, "background"),
    ).toMatchObject({ kind: "wait" });

    // Interactive draws from dedicated headroom and admits immediately.
    const interactiveTokens: string[] = [];
    for (let i = 0; i < 8; i++) {
      const admitted = await stub.admit(
        "unified",
        now,
        undefined,
        "interactive",
      );
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted") interactiveTokens.push(admitted.token);
    }
    // Interactive is still bounded once its 8-slot in-flight reserve fills.
    expect(
      await stub.admit("unified", now, undefined, "interactive"),
    ).toMatchObject({ kind: "wait" });

    for (const token of [...backgroundTokens, ...interactiveTokens]) {
      await stub.finish(token, 200, null, now);
    }

    // Now saturate the 180 starts/60s background window (72 already started).
    for (let i = 0; i < 108; i++) {
      const admitted = await stub.admit(
        "unified",
        now,
        undefined,
        "background",
      );
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted")
        await stub.finish(admitted.token, 200, null, now);
    }
    expect(
      await stub.admit("unified", now + 1, undefined, "background"),
    ).toEqual({ kind: "wait", until: now + 60_000 });

    // Interactive still gets 16 dedicated window starts above the 180 background cap.
    for (let i = 0; i < 16; i++) {
      const admitted = await stub.admit(
        "unified",
        now + 1,
        undefined,
        "interactive",
      );
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted")
        await stub.finish(admitted.token, 200, null, now + 1);
    }
    expect(
      await stub.admit("unified", now + 1, undefined, "interactive"),
    ).toEqual({ kind: "wait", until: now + 60_000 });
  });

  it("still enforces funding refusals, provider 429 cooldowns, and emits timing headers for interactive requests", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.now();

    // Paid funding refusal blocks interactive paid requests too.
    await stub.noteFundingResponse("paid", 403, GATEWAY_EMPTY, now);
    expect(
      await stub.admit("unified", now + 1, "paid:gateway", "interactive"),
    ).toMatchObject({ kind: "refused" });
    await stub.resetFundingRefusal("paid");

    // Provider 429 cooldown blocks interactive requests too.
    const admitted = await stub.admit(
      "unified",
      now + 2,
      undefined,
      "background",
    );
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind === "admitted") {
      await stub.finish(admitted.token, 429, "30", now + 2);
    }
    expect(
      await stub.admit("unified", now + 3, undefined, "interactive"),
    ).toEqual({
      kind: "wait",
      until: now + 30_002,
      providerRateLimit: true,
    });
    await stub.clearCooldowns(now + 4);

    // Fetch with priority: "interactive" succeeds even when 64 background permits are held
    // and emits admission/provider timing headers.
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, "env", {
        value: {
          AI_GATEWAY_API_KEY: "synthetic-gateway-token",
          AI: {
            run: vi.fn(
              async () =>
                new Response(
                  JSON.stringify({
                    result: { data: [[0.1, 0.2]] },
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                ),
            ),
          },
        },
      });
      const held: string[] = [];
      for (let i = 0; i < 64; i++) {
        const permit = await instance.admit(
          "unified",
          Date.now(),
          undefined,
          "background",
        );
        if (permit.kind === "admitted") held.push(permit.token);
      }
      const response = await instance.fetch(
        new Request("https://gateway.internal/egress", {
          method: "POST",
          body: JSON.stringify({
            provider: "workers-ai",
            endpoint: `run/${DEFAULT_EMBEDDING_MODEL}`,
            query: { input: ["search query"], dimensions: 512 },
            headers: { "content-type": "application/json" },
            controls: {
              priority: "interactive",
              metadata: {
                environment: "production",
                feature: "semantic-query",
                operation: "queryEmbedding",
              },
            },
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("x-cubby-egress-priority")).toBe(
        "interactive",
      );
      expect(
        Number(response.headers.get("x-cubby-egress-admit-ms")),
      ).toBeGreaterThanOrEqual(0);
      expect(
        Number(response.headers.get("x-cubby-egress-provider-ms")),
      ).toBeGreaterThanOrEqual(0);
      await response.text();
      for (const token of held) await instance.finish(token, 200, null);
    });
  });
});

// A retried claim must not count its neurons twice, every caller must see the
// day's earlier neurons, and past days must not accumulate.
describe("Workers AI daily usage", () => {
  it("claims each event once with micro-neuron precision and forgets past days", async () => {
    const name = crypto.randomUUID();
    const first = env.AI_GATEWAY_EGRESS.getByName(name);
    const second = env.AI_GATEWAY_EGRESS.getByName(name);
    const today = new Date().toISOString().slice(0, 10);
    expect(await first.claimWorkersAiNeurons(today, "a", 100.25)).toEqual({
      priorNeurons: 0,
    });
    expect(await second.claimWorkersAiNeurons(today, "b", 50.000616)).toEqual({
      priorNeurons: 100.25,
    });
    expect(await second.claimWorkersAiNeurons(today, "a", 100.25)).toEqual({
      priorNeurons: 0,
    });
    expect(await first.claimWorkersAiNeurons(today, "c", 1)).toEqual({
      priorNeurons: 150.250616,
    });
    await first.claimWorkersAiNeurons("2000-01-01", "past", 900);
    expect(
      await first.claimWorkersAiNeurons("2000-01-01", "past-retry", 1),
    ).toEqual({ priorNeurons: 0 });
  });

  // Populated baseline objects gain the ledger without losing held refusals.
  it("migrates a populated baseline object", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const now = Date.parse("2099-10-01T02:00:00Z");
    await stub.noteFundingResponse("credit", 400, CONSOLE_LIMIT, now);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TABLE workers_ai_daily_neuron_claims");
      state.storage.sql.exec("DROP TABLE workers_ai_daily_neurons");
      state.storage.sql.exec(
        "DELETE FROM __drizzle_migrations WHERE name IN (?, ?)",
        "20261202222900_workers_ai_daily_usage",
        "20261205201158_workers_ai_daily_neurons",
      );
    });
    await evictDurableObject(stub);
    expect((await stub.fundingRefusals(now)).credit).toEqual({
      until: NAMED_UNTIL,
      reason: CONSOLE_LIMIT,
    });
    const today = new Date().toISOString().slice(0, 10);
    expect(await stub.claimWorkersAiNeurons(today, "first", 10)).toEqual({
      priorNeurons: 0,
    });
  });

  // Populated Clef token ledgers migrate losslessly into micro-neurons.
  it("migrates prior Clef token usage into the shared neuron ledger", async () => {
    const stub = env.AI_GATEWAY_EGRESS.getByName(crypto.randomUUID());
    const today = new Date().toISOString().slice(0, 10);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TABLE workers_ai_daily_neuron_claims");
      state.storage.sql.exec("DROP TABLE workers_ai_daily_neurons");
      state.storage.sql.exec(
        "DELETE FROM __drizzle_migrations WHERE name = ?",
        "20261205201158_workers_ai_daily_neurons",
      );
      state.storage.sql.exec(
        "CREATE TABLE workers_ai_daily_usage (day text PRIMARY KEY, tokens integer NOT NULL)",
      );
      state.storage.sql.exec(
        "CREATE TABLE workers_ai_daily_claims (event_id text PRIMARY KEY, day text NOT NULL, prior_tokens integer NOT NULL)",
      );
      state.storage.sql.exec(
        "CREATE INDEX workers_ai_daily_claims_day ON workers_ai_daily_claims (day)",
      );
      state.storage.sql.exec(
        "INSERT INTO workers_ai_daily_usage (day, tokens) VALUES (?, ?)",
        today,
        1_000,
      );
      state.storage.sql.exec(
        "INSERT INTO workers_ai_daily_claims (event_id, day, prior_tokens) VALUES (?, ?, ?)",
        "legacy-event",
        today,
        0,
      );
    });
    await evictDurableObject(stub);
    expect(
      await stub.claimWorkersAiNeurons(today, "legacy-event", 21.818),
    ).toEqual({
      priorNeurons: 0,
    });
    expect(await stub.claimWorkersAiNeurons(today, "next-event", 5)).toEqual({
      priorNeurons: 21.818,
    });
  });
});
