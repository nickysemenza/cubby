import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  gatewayBaseURL,
  gatewayFetchThrough,
  type GatewayFetchRequest,
  type GatewayControls,
} from "~/server/ai/gateway-request";
import { declaredRefusal, runProduce } from "~/server/ai/produce-ledger";

import {
  coordinatedGatewayRequest,
  failedGatewaySend,
  GatewayAdmissionWaitError,
  receivedGatewayResponse,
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

it("waits for shared admission without returning a provider failure or spending another request body", async () => {
  vi.useFakeTimers();
  let attempts = 0;
  const bodies: string[] = [];
  const stub = {
    fetch: async (wire: Request) => {
      bodies.push(await wire.text());
      return ++attempts === 1
        ? new Response("wait", {
            status: 429,
            headers: { "x-cubby-admission-wait": "true", "retry-after": "1" },
          })
        : new Response("synthetic result");
    },
  };
  const query = vi.fn(async () => ({ synthetic: "payload" }));
  const request = { ...syntheticRequest(), query };
  const pending = coordinatedGatewayRequest(stub, "openai", request, controls);
  await vi.runAllTimersAsync();
  expect(await (await pending).text()).toBe("synthetic result");
  expect(attempts).toBe(2);
  expect(query).toHaveBeenCalledTimes(1);
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toBe(bodies[1]);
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

it.each([
  [402, '{"error":{"message":"Synthetic empty balance"}}', "ai_funding_window"],
  [401, '{"error":{"message":"Synthetic bad key"}}', "provider_capacity"],
  // The funding ladder answers a plan refusal from the response itself.
  [
    429,
    '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}',
    undefined,
  ],
  [
    400,
    '{"error":{"code":"subscription_sharing_unsupported_capability"}}',
    undefined,
  ],
  [400, '{"error":{"message":"Synthetic unreadable PDF"}}', undefined],
] as const)(
  "declares only a provider stop from an HTTP %s response %s",
  async (status, body, reason) => {
    const outcome = await runProduce(async () => {
      const response = await receivedGatewayResponse(
        new Response(body, { status }),
      );
      expect(await response.text()).toBe(body);
      return declaredRefusal();
    });
    expect(outcome).toMatchObject({
      status: "produced",
      value: reason && { reason },
    });
  },
);

it.each([502, 400])(
  "returns HTTP %s from coordinated egress while its body remains open",
  async (status) => {
    vi.useFakeTimers();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("Synthetic failure"));
        },
      }),
      { status },
    );
    const observe = vi.fn();
    const gateway = gatewayFetchThrough({
      provider: "openai",
      gateway: (request) =>
        coordinatedGatewayRequest(
          { fetch: async () => upstream },
          "openai",
          request,
          controls,
        ).then(receivedGatewayResponse),
      onErrorResponse: observe,
    });
    try {
      const pending = gateway(`${gatewayBaseURL("openai")}/responses`, {
        method: "POST",
        body: "{}",
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(observe).toHaveBeenCalledOnce();
      expect(observe).toHaveBeenCalledWith(
        expect.objectContaining({ status, body: "Synthetic failure" }),
      );
      expect(await pending).toBe(upstream);
    } finally {
      void upstream.body?.cancel();
    }
  },
);

it("declares the egress object's capacity wait with its own reason and time", async () => {
  const retryAt = Date.now() + 5_000;
  const outcome = await runProduce(async () => {
    try {
      failedGatewaySend(new GatewayAdmissionWaitError(retryAt, "rate_limit"));
    } catch {
      return declaredRefusal();
    }
  });
  expect(outcome).toMatchObject({
    status: "produced",
    value: { reason: "rate_limit", until: new Date(retryAt) },
  });
});

it("forwards interactive priority controls to the egress durable object", async () => {
  let received: unknown;
  const response = await coordinatedGatewayRequest(
    {
      fetch: async (wire) => {
        received = await wire.json();
        return new Response("synthetic result", {
          headers: {
            "x-cubby-egress-admit-ms": "1",
            "x-cubby-egress-provider-ms": "12",
            "x-cubby-egress-priority": "interactive",
          },
        });
      },
    },
    "workers-ai",
    syntheticRequest(),
    { ...controls, priority: "interactive" },
  );
  expect(await response.text()).toBe("synthetic result");
  expect(received).toMatchObject({
    provider: "workers-ai",
    controls: { priority: "interactive" },
  });
});
