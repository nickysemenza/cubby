import type {
  GatewayFetchRequest,
  GatewayControls,
} from "@cubby/shared/ai/gateway-request";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { rejectsContent, runProduce } from "~/server/ai/produce-ledger";

import { AiWorkDeferredError, withCooperativeAiWork } from "./cooperative-work";
import {
  coordinatedGatewayRequest,
  GatewayAdmissionWaitError,
  recordedPlanInference,
} from "./gateway-egress-client";

afterEach(() => vi.useRealTimers());
const controls = {
  metadata: {
    environment: "production",
    feature: "synthetic",
    operation: "synthetic",
  },
} satisfies GatewayControls;
const syntheticRequest = (): GatewayFetchRequest => ({
  endpoint: "responses",
  input: "https://gateway.internal/responses",
  init: { method: "POST", body: "{}" },
  headers: new Headers(),
  signal: undefined,
  query: async () => ({}),
});

// A short admission wait releases the invocation without inflating its retry deadline.
it.each([1, 60])(
  "yields after one attempt and preserves a %s-second retry deadline",
  async (seconds) => {
    vi.useFakeTimers();
    let attempts = 0;
    const pending = withCooperativeAiWork(() =>
      coordinatedGatewayRequest(
        {
          fetch: async () => {
            attempts++;
            return new Response("wait", {
              status: 429,
              headers: {
                "x-cubby-admission-wait": "true",
                "retry-after": String(seconds),
              },
            });
          },
        },
        "workers-ai",
        syntheticRequest(),
        controls,
      ),
    );
    await expect(pending).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AiWorkDeferredError &&
        error.until === Date.now() + seconds * 1_000,
    );
    expect(attempts).toBe(1);
  },
);

it("waits for shared admission without returning a provider failure or spending another request body", async () => {
  vi.useFakeTimers();
  let attempts = 0;
  const stub = {
    fetch: async () =>
      ++attempts === 1
        ? new Response("wait", {
            status: 429,
            headers: { "x-cubby-admission-wait": "true", "retry-after": "1" },
          })
        : new Response("synthetic result"),
  };
  const request = syntheticRequest();
  const pending = coordinatedGatewayRequest(stub, "openai", request, controls);
  await vi.runAllTimersAsync();
  expect(await (await pending).text()).toBe("synthetic result");
  expect(attempts).toBe(2);
});

it("forwards a member's abort to the active egress fetch", async () => {
  const controller = new AbortController();
  const received = Promise.withResolvers<void>();
  const request = { ...syntheticRequest(), signal: controller.signal };
  const pending = coordinatedGatewayRequest(
    {
      fetch: async (wire) => {
        const response = Promise.withResolvers<Response>();
        wire.signal.addEventListener(
          "abort",
          () => response.reject(wire.signal.reason),
          { once: true },
        );
        received.resolve();
        return response.promise;
      },
    },
    "openai",
    request,
    controls,
  );
  await received.promise;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});

it("reports a typed deferral when the cooldown exceeds the admission deadline", async () => {
  const request = syntheticRequest();
  const now = Date.now();
  await expect(
    coordinatedGatewayRequest(
      {
        fetch: async () =>
          new Response("wait", {
            status: 429,
            headers: {
              "x-cubby-admission-wait": "rate_limit",
              "retry-after": "60",
            },
          }),
      },
      "openai",
      request,
      controls,
    ),
  ).rejects.toSatisfy(
    (error) =>
      error instanceof GatewayAdmissionWaitError &&
      error.reason === "rate_limit" &&
      error.retryAt >= now + 60_000,
  );
});

// A plan's 400 for an unreadable attachment is proven unbilled and final,
// not an unknown outcome a member must settle.
it("records a ChatGPT plan's content rejection as a final rejection", async () => {
  const outcome = await runProduce(async () => {
    const response = await recordedPlanInference(async (options) => {
      options.onSelected?.();
      return Response.json(
        { error: { message: "The PDF is password protected" } },
        { status: 400 },
      );
    });
    throw new Error(`HTTP ${response?.status}`);
  });
  expect(outcome.status).toBe("failed");
  expect(outcome.status === "failed" && rejectsContent(outcome.rejected)).toBe(
    true,
  );
});
