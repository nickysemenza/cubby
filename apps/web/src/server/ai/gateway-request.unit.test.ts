import {
  CHAT_PROVIDERS,
  DECISION_MODEL,
  QUALITY_MODEL,
} from "@cubby/schemas/values/ai/models";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { readFundingErrorBody } from "./funding-refusal";
import {
  gatewayBaseURL,
  gatewayFetchThrough,
  runProviderGateway,
  streamOutcome,
} from "./gateway-request";

it("returns bounded error diagnostics without waiting for an open upstream body to end", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(4_096).fill(65));
    },
  });
  const observed: string[] = [];
  const response = new Response(body, { status: 502 });
  const send = gatewayFetchThrough({
    provider: "openai",
    gateway: async () => response,
    onErrorResponse: (failure) => observed.push(failure.body),
  });
  try {
    const returned = await Promise.race([
      send(`${gatewayBaseURL("openai")}/responses`, {
        method: "POST",
        body: "{}",
      }),
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error("Diagnostics waited for upstream EOF")),
          250,
        ),
      ),
    ]);
    expect(returned).toBe(response);
    expect(observed).toEqual(["A".repeat(4_096)]);
  } finally {
    void response.body?.cancel();
  }
});

it.each(["{", "[]", "null"])(
  "rejects an invalid SDK query before the gateway sends %j",
  async (body) => {
    const transmitted = vi.fn();
    const send = gatewayFetchThrough({
      provider: "openai",
      gateway: async (request) => {
        const query = await request.query();
        transmitted(query);
        return Response.json(query);
      },
    });
    const url = `${gatewayBaseURL("openai")}/responses`;
    await expect(send(url, { method: "POST", body })).rejects.toThrow(
      /JSON|Invalid input/u,
    );
    expect(transmitted).not.toHaveBeenCalled();
    expect(await (await send(url, { method: "POST" })).json()).toEqual({});
  },
);

it("keeps streamed SDK body read failures from becoming empty requests", async () => {
  const failure = new Error("Synthetic SDK body failure");
  const transmitted = vi.fn();
  const send = gatewayFetchThrough({
    provider: "openai",
    gateway: async (request) => {
      const query = await request.query();
      transmitted(query);
      return Response.json(query);
    },
  });
  await expect(
    send(`${gatewayBaseURL("openai")}/responses`, {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.error(failure);
        },
      }),
    }),
  ).rejects.toBe(failure);
  expect(transmitted).not.toHaveBeenCalled();
});

it("does not invoke the live test peer if paid admission cancels the request", async () => {
  const controller = new AbortController();
  const peer = vi.fn(async () => new Response("Unexpected send"));
  const send = gatewayFetchThrough({
    provider: "openai",
    gateway: peer,
    testPeer: () => peer,
    beforeRequest: async () => controller.abort(),
  });
  await expect(
    send(`${gatewayBaseURL("openai")}/responses`, {
      method: "POST",
      signal: controller.signal,
      body: "{}",
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(peer).not.toHaveBeenCalled();
});

// A required disconnected plan must not silently spend through chat APIs;
// reservations must finish before every actual paid request, including peers
// and retries. Response/transport observers do not authorize a transmission.
describe("gateway paid-route admission", () => {
  const decisionUrl = `${gatewayBaseURL("workers-ai")}/run/${DECISION_MODEL}`;
  const decisionInit = {
    method: "POST",
    body: JSON.stringify({
      questions: [{ question: "Synthetic related mail?" }],
    }),
  };

  it.each(["gateway", "testPeer"] as const)(
    "awaits admission before transmitting the actual %s request",
    async (route) => {
      const events: string[] = [];
      let releaseAdmission: () => void = () => {};
      const admission = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      const transmit = async () => {
        events.push("transmit");
        return new Response("synthetic response");
      };
      const beforeRequest = vi.fn(async () => {
        events.push("admission");
        await admission;
        events.push("admitted");
      });
      const send = gatewayFetchThrough({
        provider: "workers-ai",
        beforeRequest,
        testPeer: route === "testPeer" ? () => transmit : undefined,
        gateway: transmit,
        onTransport: () => events.push("observed transport"),
        onResponse: () => events.push("observed response"),
      });
      const pending = send(decisionUrl, decisionInit);
      try {
        await vi.waitFor(() => expect(events).toEqual(["admission"]));
      } finally {
        releaseAdmission();
        await pending;
      }
      expect(beforeRequest).toHaveBeenCalledOnce();
      expect(events).toEqual([
        "admission",
        "admitted",
        "observed transport",
        "transmit",
        "observed response",
      ]);
    },
  );

  it.each(["gateway", "testPeer"] as const)(
    "refuses the actual %s request without transmission when admission rejects",
    async (route) => {
      const transmit = vi.fn(async () => new Response("must not transmit"));
      const controller = new AbortController();
      const onTransport = vi.fn();
      const onResponse = vi.fn();
      const send = gatewayFetchThrough({
        provider: "workers-ai",
        beforeRequest: async ({ request }) => {
          expect(request.endpoint).toBe(`run/${DECISION_MODEL}`);
          expect(request.headers.get("x-synthetic-request")).toBe("preserved");
          controller.abort("Synthetic caller cancellation");
          expect(request.signal?.reason).toBe("Synthetic caller cancellation");
          expect(await request.query()).toEqual({
            questions: [{ question: "Synthetic related mail?" }],
            normalized: true,
          });
          throw new Error("Synthetic reservation refused.");
        },
        rewriteQuery: (query) => ({ ...query, normalized: true }),
        testPeer: route === "testPeer" ? () => transmit : undefined,
        gateway: transmit,
        onTransport,
        onResponse,
      });
      await expect(
        send(
          new Request(decisionUrl, {
            ...decisionInit,
            headers: { "x-synthetic-request": "preserved" },
            signal: controller.signal,
          }),
        ),
      ).rejects.toThrow("Synthetic reservation refused.");
      expect(transmit).not.toHaveBeenCalled();
      expect(onTransport).not.toHaveBeenCalled();
      expect(onResponse).not.toHaveBeenCalled();
    },
  );

  it("admits each retry separately instead of reusing the first reservation", async () => {
    const beforeRequest = vi.fn(async () => {});
    const gateway = vi.fn(async () => new Response("retry", { status: 429 }));
    const send = gatewayFetchThrough({
      provider: "workers-ai",
      beforeRequest,
      gateway,
    });
    await send(decisionUrl, decisionInit);
    await send(decisionUrl, decisionInit);
    expect(beforeRequest).toHaveBeenCalledTimes(2);
    expect(gateway).toHaveBeenCalledTimes(2);
  });
});

describe("gateway required subscription", () => {
  const url = `${gatewayBaseURL("openai")}/responses`;
  const init = {
    method: "POST",
    body: JSON.stringify({ model: QUALITY_MODEL, input: [] }),
  };

  it.each([16_384, 16_385])(
    "reads a funding error body only when it fits 16 KiB (%s bytes)",
    async (bytes) => {
      const response = new Response("x".repeat(bytes), { status: 429 });
      expect(await readFundingErrorBody(response)).toHaveLength(
        bytes === 16_384 ? bytes : 0,
      );
      expect(await response.text()).toHaveLength(bytes);
    },
  );

  it("does not transmit if admission completes after cancellation", async () => {
    const controller = new AbortController();
    const gateway = vi.fn(async () => new Response("must not transmit"));
    const send = gatewayFetchThrough({
      provider: "workers-ai",
      beforeRequest: async () => {
        controller.abort(new Error("Synthetic caller cancelled"));
      },
      gateway,
    });
    await expect(
      send(url, { ...init, signal: controller.signal }),
    ).rejects.toThrow("Synthetic caller cancelled");
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(["absent", "disconnected"] as const)(
    "refuses an %s required ChatGPT subscription without paid chat fallback",
    async (state) => {
      const gateway = vi.fn(async () => new Response("paid fallback"));
      const beforePaidRequest = vi.fn(async () => {});
      const send = gatewayFetchThrough({
        provider: "openai",
        funding: "subscription",
        chatGpt: state === "disconnected" ? async () => null : undefined,
        beforeRequest: async ({ metered }) => {
          if (metered) await beforePaidRequest();
        },
        gateway,
      });
      const response = await send(url, init);
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({
        error: { code: "subscription_unavailable" },
      });
      expect(gateway).not.toHaveBeenCalled();
      expect(beforePaidRequest).not.toHaveBeenCalled();
    },
  );

  it("uses the connected subscription without a paid reservation and preserves its response", async () => {
    const gateway = vi.fn(async () => new Response("paid fallback"));
    const beforePaidRequest = vi.fn(async () => {});
    const transports: string[] = [];
    const send = gatewayFetchThrough({
      provider: "openai",
      funding: "subscription",
      chatGpt: async (_query, options) => {
        options?.onSelected?.();
        return new Response("subscription original");
      },
      beforeRequest: async ({ metered }) => {
        if (metered) await beforePaidRequest();
      },
      gateway,
      onTransport: (route) => transports.push(route),
    });
    expect(await (await send(url, init)).text()).toBe("subscription original");
    expect(transports).toEqual(["chatgpt"]);
    expect(gateway).not.toHaveBeenCalled();
    expect(beforePaidRequest).not.toHaveBeenCalled();
  });

  it("does not replace a selected subscription failure with a paid request", async () => {
    const gateway = vi.fn(async () => new Response("paid fallback"));
    const beforePaidRequest = vi.fn(async () => {});
    const send = gatewayFetchThrough({
      provider: "openai",
      funding: "subscription",
      chatGpt: async () => {
        throw new Error("Synthetic connected-plan failure.");
      },
      beforeRequest: async ({ metered }) => {
        if (metered) await beforePaidRequest();
      },
      gateway,
    });
    await expect(send(url, init)).rejects.toThrow(
      "Synthetic connected-plan failure.",
    );
    expect(gateway).not.toHaveBeenCalled();
    expect(beforePaidRequest).not.toHaveBeenCalled();
  });
});

// SDKs can replace an HTTP 200 stream refusal with a status-less Error. Passive
// diagnostics must retain that envelope without consuming, replaying, delaying
// or changing the provider stream; incomplete/oversized frames stay unobserved.
describe("subscription stream diagnostics", () => {
  const quota = "subscription_sharing_usage_limit_exceeded";
  const headers = {
    "content-type": "text/event-stream",
    "x-request-id": "synthetic-request",
  };

  it.each([
    {
      event: "error",
      payload: { error: { code: quota, message: "Synthetic quota é" } },
    },
    {
      event: "error",
      payload: { type: "error", code: quota, message: "Synthetic quota é" },
    },
    {
      event: "response.failed",
      payload: {
        type: "response.failed",
        response: {
          error: { code: quota, message: "Synthetic quota é" },
          output: [],
        },
      },
    },
  ])(
    "retains a fragmented $event refusal and forwards its exact bytes without paid replay",
    async ({ event, payload }) => {
      const text = `event: ${event}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;
      const bytes = new TextEncoder().encode(text);
      let offset = 0;
      const failures: Array<{ status: number; body: string }> = [];
      const gateway = vi.fn();
      const admission = vi.fn();
      const send = gatewayFetchThrough({
        provider: "openai",
        funding: "subscription",
        beforeRequest: async ({ metered }) => {
          if (metered) await admission();
        },
        chatGpt: async (_query, options) => {
          options?.onSelected?.();
          return new Response(
            new ReadableStream({
              pull(controller) {
                if (offset === bytes.length) controller.close();
                else controller.enqueue(bytes.slice(offset, ++offset));
              },
            }),
            { headers },
          );
        },
        gateway,
        onErrorResponse: (failure) => failures.push(failure),
      });
      const response = await send(`${gatewayBaseURL("openai")}/responses`, {
        body: "{}",
        method: "POST",
      });
      expect(failures).toEqual([]);
      expect(await response.text()).toBe(text);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-request-id")).toBe("synthetic-request");
      expect(failures).toHaveLength(1);
      expect(failures[0]?.status).toBe(200);
      expect(failures[0]?.body).toContain(quota);
      expect(failures[0]?.body).toContain("Synthetic quota é");
      expect(failures[0]?.body).toContain("synthetic-request");
      expect(failures[0]?.body).toContain(event);
      expect(admission).not.toHaveBeenCalled();
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it("retains preceding activity without retaining its output in diagnostics", async () => {
    const output = {
      type: "response.output_text.delta",
      delta: "Synthetic private output",
    };
    const failure = {
      type: "response.failed",
      response: { error: { code: quota }, output: [] },
    };
    const text = `data: ${JSON.stringify(output)}\n\ndata: ${JSON.stringify(failure)}\n\n`;
    const diagnostics: string[] = [];
    const send = gatewayFetchThrough({
      provider: "openai",
      chatGpt: async () => new Response(text, { headers }),
      gateway: vi.fn(),
      onErrorResponse: (f) => diagnostics.push(f.body),
    });
    const response = await send(`${gatewayBaseURL("openai")}/responses`, {
      body: "{}",
      method: "POST",
    });
    expect(await response.text()).toBe(text);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("response.output_text.delta");
    expect(diagnostics[0]).not.toContain(output.delta);
  });

  it.each([
    'event: error\ndata: {"error":',
    `event: error\ndata: ${"x".repeat(70_000)}\n\n`,
  ])("leaves incomplete or oversized envelopes untouched", async (text) => {
    const observer = vi.fn();
    const send = gatewayFetchThrough({
      provider: "openai",
      chatGpt: async () => new Response(text, { headers }),
      gateway: vi.fn(),
      onErrorResponse: observer,
    });
    const response = await send(`${gatewayBaseURL("openai")}/responses`, {
      body: "{}",
      method: "POST",
    });
    expect(await response.text()).toBe(text);
    expect(observer).not.toHaveBeenCalled();
  });
});

// Review regressions: failed-response output is not error evidence; a frame's
// diagnostic eligibility must not depend on the upstream chunk boundaries.
describe("stream diagnostic privacy and envelope bounds", () => {
  const headers = { "content-type": "text/event-stream" };
  it("retains only the provider error when the failed response embeds output", async () => {
    const error = {
      code: "synthetic_error",
      message: "Synthetic provider diagnostic",
      extra: "Original diagnostic field",
    };
    const payload = {
      type: "response.failed",
      response: {
        error,
        output: [
          {
            type: "message",
            content: [{ text: "Synthetic private failed output" }],
          },
        ],
      },
    };
    const text = `data: ${JSON.stringify(payload)}\n\n`;
    const diagnostics: string[] = [];
    const send = gatewayFetchThrough({
      provider: "openai",
      gateway: async () => new Response(text, { headers }),
      onErrorResponse: (f) => diagnostics.push(f.body),
    });
    const response = await send(`${gatewayBaseURL("openai")}/responses`, {
      body: "{}",
      method: "POST",
    });
    expect(await response.text()).toBe(text);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain(JSON.stringify(error));
    expect(diagnostics[0]).not.toContain("Synthetic private failed output");
  });

  it.each([1_000, 65_536])(
    "ignores the same complete oversized frame in %i-byte chunks",
    async (chunkSize) => {
      const text = `event: error\ndata: ${JSON.stringify({ code: "synthetic_error", message: "x".repeat(20_000) })}\n\n`;
      const bytes = new TextEncoder().encode(text);
      let offset = 0;
      const observer = vi.fn();
      const send = gatewayFetchThrough({
        provider: "openai",
        gateway: async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                if (offset >= bytes.length) controller.close();
                else {
                  controller.enqueue(bytes.slice(offset, offset + chunkSize));
                  offset += chunkSize;
                }
              },
            }),
            { headers },
          ),
        onErrorResponse: observer,
      });
      const response = await send(`${gatewayBaseURL("openai")}/responses`, {
        body: "{}",
        method: "POST",
      });
      expect(await response.text()).toBe(text);
      expect(observer).not.toHaveBeenCalled();
    },
  );
});

// SSE ignores unknown fields and invalid retry hints. Those warnings must not
// suppress a later complete provider error or alter the original stream.
it("retains a provider error after an ignorable SSE field", async () => {
  const text = `extension: synthetic\nevent: error\ndata: {"code":"synthetic_error","message":"Synthetic provider diagnostic"}\n\n`;
  const observer = vi.fn();
  const send = gatewayFetchThrough({
    provider: "openai",
    gateway: async () =>
      new Response(text, {
        headers: { "content-type": "text/event-stream" },
      }),
    onErrorResponse: observer,
  });
  const response = await send(`${gatewayBaseURL("openai")}/responses`, {
    body: "{}",
    method: "POST",
  });
  expect(await response.text()).toBe(text);
  expect(observer).toHaveBeenCalledTimes(1);
});

// Preserve later error evidence after large output, honor every SSE line ending,
// and keep the complete diagnostic within its byte cap without broken UTF-8.
describe("bounded stream error evidence", () => {
  const headers = { "content-type": "text/event-stream" };
  it("observes a small error after an oversized preceding output event", async () => {
    const text = `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "x".repeat(17_000) })}\n\nevent: error\ndata: {"code":"synthetic_error"}\n\n`;
    const diagnostics: string[] = [];
    const send = gatewayFetchThrough({
      provider: "openai",
      gateway: async () => new Response(text, { headers }),
      onErrorResponse: (f) => diagnostics.push(f.body),
    });
    expect(
      await (
        await send(`${gatewayBaseURL("openai")}/responses`, {
          body: "{}",
          method: "POST",
        })
      ).text(),
    ).toBe(text);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain('"eventsSeen":1');
    expect(diagnostics[0]).toContain("response.output_text.delta");
    expect(diagnostics[0]).not.toContain('"delta"');
  });

  it("retains a CR-delimited complete error in 1-byte chunks with trailing comment", async () => {
    const text = `event: error\rdata: {"code":"synthetic_error"}\r\r:synthetic comment`;
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    const observer = vi.fn();
    const send = gatewayFetchThrough({
      provider: "openai",
      gateway: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (offset >= bytes.length) controller.close();
              else {
                controller.enqueue(bytes.slice(offset, offset + 1));
                offset += 1;
              }
            },
          }),
          { headers },
        ),
      onErrorResponse: observer,
    });
    expect(
      await (
        await send(`${gatewayBaseURL("openai")}/responses`, {
          body: "{}",
          method: "POST",
        })
      ).text(),
    ).toBe(text);
    expect(observer).toHaveBeenCalledTimes(1);
  });

  it.each(["x".repeat(4_200), "aaa" + "😀".repeat(1_100)])(
    "bounds the entire diagnostic without corrupting UTF-8 (%#)",
    async (message) => {
      const text = `event: error\ndata: ${JSON.stringify({ code: "synthetic_error", message })}\n\n`;
      const diagnostics: string[] = [];
      const send = gatewayFetchThrough({
        provider: "openai",
        gateway: async () => new Response(text, { headers }),
        onErrorResponse: (f) => diagnostics.push(f.body),
      });
      expect(
        await (
          await send(`${gatewayBaseURL("openai")}/responses`, {
            body: "{}",
            method: "POST",
          })
        ).text(),
      ).toBe(text);
      expect(diagnostics).toHaveLength(1);
      expect(
        new TextEncoder().encode(diagnostics[0]).byteLength,
      ).toBeLessThanOrEqual(4_096);
      expect(diagnostics[0]).not.toContain("\uFFFD");
    },
  );
});

// Regression: a provider SDK that requested `stream: true` parses SSE whatever
// the response MIME says, so a refusal streamed under a missing or wrong
// Content-Type reached the SDK as bare prose with no retained diagnostics.
describe("requested stream diagnostics", () => {
  const quota = "subscription_sharing_usage_limit_exceeded";
  const refusal = `event: error\ndata: ${JSON.stringify({ error: { code: quota, message: "Synthetic quota" } })}\n\n`;
  const streamed = JSON.stringify({ model: "synthetic", stream: true });

  function upstream(text: string, contentType: string | undefined) {
    const headers = new Headers({ "x-request-id": "synthetic-request" });
    if (contentType) headers.set("content-type", contentType);
    // A byte body sets no Content-Type of its own.
    return new Response(new TextEncoder().encode(text), { headers });
  }

  it.each([undefined, "application/json", "text/plain; charset=utf-8"])(
    "observes a subscription refusal under Content-Type %s without changing the response",
    async (contentType) => {
      const failures: Array<{ status: number; body: string }> = [];
      const gateway = vi.fn();
      const admission = vi.fn();
      const send = gatewayFetchThrough({
        provider: "openai",
        beforeRequest: async ({ metered }) => {
          if (metered) await admission();
        },
        chatGpt: async () => upstream(refusal, contentType),
        gateway,
        onErrorResponse: (failure) => failures.push(failure),
      });
      const response = await send(`${gatewayBaseURL("openai")}/responses`, {
        body: streamed,
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(contentType ?? null);
      expect(response.headers.get("x-request-id")).toBe("synthetic-request");
      expect(await response.text()).toBe(refusal);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.body).toContain(quota);
      expect(failures[0]?.body).toContain("synthetic-request");
      expect(admission).not.toHaveBeenCalled();
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it("observes a paid-route stream the SDK requested from its raw string body", async () => {
    const observer = vi.fn();
    const send = gatewayFetchThrough({
      provider: "openai",
      gateway: async () => upstream(refusal, undefined),
      onErrorResponse: observer,
    });
    const response = await send(`${gatewayBaseURL("openai")}/responses`, {
      body: streamed,
      method: "POST",
    });
    expect(await response.text()).toBe(refusal);
    expect(observer).toHaveBeenCalledTimes(1);
  });

  it("does not pull ahead of the SDK or swallow cancellation for a mislabelled requested stream", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const send = gatewayFetchThrough({
      provider: "openai",
      chatGpt: async () =>
        new Response(
          new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
          { headers: { "content-type": "application/json" } },
        ),
      gateway: vi.fn(),
      onErrorResponse: vi.fn(),
    });
    const response = await send(`${gatewayBaseURL("openai")}/responses`, {
      body: streamed,
      method: "POST",
    });
    expect(pull).not.toHaveBeenCalled();
    await response.body?.cancel("synthetic cancellation");
    expect(cancel).toHaveBeenCalledWith("synthetic cancellation");
  });

  it.each([
    ["{}", "application/json", JSON.stringify({ error: { code: quota } })],
    [JSON.stringify({ stream: false }), "text/plain", refusal],
  ])(
    "never observes an ordinary body when the request %s did not stream",
    async (requestBody, contentType, text) => {
      const observer = vi.fn();
      const send = gatewayFetchThrough({
        provider: "openai",
        chatGpt: async () => upstream(text, contentType),
        gateway: vi.fn(),
        onErrorResponse: observer,
      });
      const response = await send(`${gatewayBaseURL("openai")}/responses`, {
        body: requestBody,
        method: "POST",
      });
      expect(await response.text()).toBe(text);
      expect(observer).not.toHaveBeenCalled();
    },
  );

  it("leaves a streamed request body for the route that transmits it", async () => {
    const sent: string[] = [];
    const send = gatewayFetchThrough({
      provider: "anthropic",
      gateway: async (request) => {
        sent.push(await new Response(request.init?.body).text());
        return upstream(refusal, "text/event-stream");
      },
      onErrorResponse: vi.fn(),
    });
    const response = await send(`${gatewayBaseURL("anthropic")}/messages`, {
      body: new Blob([streamed]).stream(),
      method: "POST",
      // @ts-expect-error Node requires `duplex` for a streamed request body.
      duplex: "half",
    });
    await response.text();
    expect(sent).toEqual([streamed]);
  });

  it("retains a bounded JSON-string error event but not other JSON-string events", async () => {
    const prose = `Synthetic usage limit ${"é".repeat(5_000)}`;
    const text = `data: ${JSON.stringify("Synthetic private output")}\n\nevent: error\ndata: ${JSON.stringify(prose)}\n\n`;
    const diagnostics: string[] = [];
    const send = gatewayFetchThrough({
      provider: "openai",
      chatGpt: async () => upstream(text, undefined),
      gateway: vi.fn(),
      onErrorResponse: (failure) => diagnostics.push(failure.body),
    });
    const response = await send(`${gatewayBaseURL("openai")}/responses`, {
      body: streamed,
      method: "POST",
    });
    expect(await response.text()).toBe(text);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("Synthetic usage limit");
    expect(diagnostics[0]).not.toContain("Synthetic private output");
    expect(
      new TextEncoder().encode(diagnostics[0]).byteLength,
    ).toBeLessThanOrEqual(4_096);
  });
});

// OpenAI refuses flex capacity inside a 200 stream, and every refusal ended a
// Mail import Run. An unbilled refusal before any output resends at standard;
// a stream with output passes through byte for byte.
describe("flex service tier", () => {
  // Delivered in 16 KiB reads, as a provider stream arrives.
  const sse = (...events: object[]) => {
    const bytes = new TextEncoder().encode(
      events
        .map(
          (event) =>
            `event: ${"type" in event ? String(event.type) : "message"}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(""),
    );
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) return controller.close();
          controller.enqueue(bytes.slice(offset, offset + 16_384));
          offset += 16_384;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const send = (first: Response) => {
    const tiers: string[] = [];
    const fetcher = gatewayFetchThrough({
      provider: "openai",
      funding: "openai_credit",
      flex: true,
      gateway: async (request) => {
        const body = z
          .object({ service_tier: z.string().optional() })
          .parse(await request.query());
        tiers.push(body.service_tier ?? "standard");
        return tiers.length === 1 ? first : sse({ type: "response.completed" });
      },
    });
    const response = fetcher(`${gatewayBaseURL("openai")}/responses`, {
      method: "POST",
      body: JSON.stringify({ stream: true }),
    });
    return { tiers, response };
  };

  it("resends a stream refused for flex capacity at standard", async () => {
    // The shape production returned, after these lifecycle events.
    const refused = {
      type: "error",
      error: {
        type: "resource_unavailable",
        code: "flex_unavailable",
        message:
          "Flex processing is temporarily unavailable. Please try again later or use standard processing.",
      },
    };
    // Lifecycle events echo the request; a coordinator's passed 64 KiB.
    const echo = { instructions: "Synthetic instructions. ".repeat(4_000) };
    const { tiers, response } = send(
      sse(
        { type: "response.created", response: echo },
        { type: "response.in_progress", response: echo },
        { type: "keepalive" },
        refused,
      ),
    );
    expect(await (await response).text()).toContain("response.completed");
    expect(tiers).toEqual(["flex", "standard"]);
  });

  it.each(["", "application/json", "TEXT/EVENT-STREAM; charset=utf-8"])(
    "replays capacity refusals from data-only lifecycle frames with MIME %j",
    async (contentType) => {
      const first = new Response(
        `data: ${JSON.stringify({
          type: "response.created",
          response: { instructions: "Synthetic input. ".repeat(5_000) },
        })}\n\ndata: {"type":"error","error":{"code":"resource_unavailable"}}\n\n`,
        { headers: contentType ? { "content-type": contentType } : {} },
      );
      if (!contentType) first.headers.delete("content-type");
      const { tiers, response } = send(first);
      expect(await (await response).text()).toContain("response.completed");
      expect(tiers).toEqual(["flex", "standard"]);
    },
  );

  it.each([true, false])(
    "preserves a refusal beyond the hold budget (crossing chunk: %s)",
    async (crossingChunk) => {
      const budget = 1_048_576;
      // One valid lifecycle event whose last delimiter falls exactly at the cap.
      const head =
        'data: {"type":"response.created","response":{"instructions":"';
      const tail = '"}}\n\n';
      const prefix =
        head + "x".repeat(budget - head.length - tail.length) + tail;
      const failure =
        'data: {"type":"error","error":{"code":"resource_unavailable"}}\n\n';
      const first = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            if (crossingChunk)
              controller.enqueue(encoder.encode(prefix + failure));
            else {
              controller.enqueue(encoder.encode(prefix));
              controller.enqueue(encoder.encode(failure));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
      const { tiers, response } = send(first);
      expect(await (await response).text()).toBe(prefix + failure);
      expect(tiers).toEqual(["flex"]);
    },
  );

  it("rechecks openai_credit admission before a flex resend", async () => {
    const refusal = new Error("Synthetic Run no longer executable");
    const admission = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(refusal);
    const gateway = vi.fn(async () =>
      sse({ type: "error", error: { code: "resource_unavailable" } }),
    );
    const send = gatewayFetchThrough({
      provider: "openai",
      funding: "openai_credit",
      flex: true,
      gateway,
      beforeRequest: async () => admission(),
    });
    await expect(
      send(`${gatewayBaseURL("openai")}/responses`, {
        method: "POST",
        body: '{"stream":true}',
      }),
    ).rejects.toBe(refusal);
    expect(admission).toHaveBeenCalledTimes(2);
    expect(gateway).toHaveBeenCalledOnce();
  });

  it("does not resend when a flex refusal arrives after cancellation", async () => {
    const controller = new AbortController();
    const gateway = vi.fn(async () => {
      controller.abort();
      return sse({ type: "error", error: { code: "resource_unavailable" } });
    });
    const send = gatewayFetchThrough({
      provider: "openai",
      flex: true,
      gateway,
    });
    await expect(
      send(`${gatewayBaseURL("openai")}/responses`, {
        method: "POST",
        signal: controller.signal,
        body: '{"stream":true}',
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(gateway).toHaveBeenCalledOnce();
  });

  it("passes a flex stream with output through unchanged", async () => {
    const output = { type: "response.output_text.delta", delta: "Synthetic" };
    const first = sse({ type: "response.created" }, output);
    const expected = await first.clone().text();
    const { tiers, response } = send(first);
    expect(await (await response).text()).toBe(expected);
    expect(tiers).toEqual(["flex"]);
  });
});

describe("runProviderGateway paid chat routing", () => {
  const dispatch = (
    provider: string,
    endpoint: string,
    model: string,
    headers = new Headers(),
  ) =>
    runProviderGateway({
      accountId: "example",
      gatewayId: "cubby",
      token: "example-token",
      provider,
      request: {
        endpoint,
        headers,
        input: new URL(`${gatewayBaseURL(provider)}/${endpoint}`),
        init: { method: "POST" },
        signal: undefined,
        query: async () => ({ model, messages: [] }),
      },
      controls: {
        metadata: {
          environment: "development",
          feature: "synthetic",
          operation: "route-test",
        },
      },
      fetcher: async (input, init) => {
        const sent = new Request(input, init);
        return Response.json({
          url: sent.url,
          auth: sent.headers.get("authorization"),
          gatewayAuth: sent.headers.get("cf-aig-authorization"),
          body: await sent.json(),
        });
      },
    });

  it.each([
    ["openai", "responses", QUALITY_MODEL],
    [
      "anthropic",
      "v1/messages?beta=true",
      CHAT_PROVIDERS.anthropic.models.standard,
    ],
  ])(
    "sends %s %s directly to the native gateway provider URL without Unified Billing translation",
    async (provider, endpoint, model) => {
      expect(await (await dispatch(provider, endpoint, model)).json()).toEqual({
        url: `https://gateway.ai.cloudflare.com/v1/example/cubby/${provider}/${endpoint}`,
        auth: null,
        gatewayAuth: "Bearer example-token",
        body: {
          model,
          messages: [],
        },
      });
    },
  );

  it.each([
    ["cf-aig-byok-alias", "custom"],
    ["cf-aig-no-wholesale", "true"],
  ])("keeps %s on the native gateway route", async (header, value) => {
    const response = await dispatch(
      "openai",
      "responses",
      QUALITY_MODEL,
      new Headers({ [header]: value }),
    );
    expect(await response.json()).toEqual({
      url: "https://gateway.ai.cloudflare.com/v1/example/cubby/openai/responses",
      auth: null,
      gatewayAuth: "Bearer example-token",
      body: { model: QUALITY_MODEL, messages: [] },
    });
  });

  it("enforces unified beforeRequest admission before sending a ChatGPT subscription request", async () => {
    const refusal = new Error("run cancelled before subscription send");
    const chatGpt = vi.fn(async () => new Response("unexpected"));
    const gateway = vi.fn(async () => new Response("unexpected"));
    const beforeRequest = vi.fn(async () => {
      throw refusal;
    });
    const send = gatewayFetchThrough({
      provider: "openai",
      funding: "subscription",
      chatGpt,
      gateway,
      beforeRequest,
    });
    await expect(
      send(`${gatewayBaseURL("openai")}/responses`, {
        method: "POST",
        body: JSON.stringify({ model: QUALITY_MODEL }),
      }),
    ).rejects.toBe(refusal);
    expect(beforeRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        metered: false,
        funding: "subscription",
      }),
    );
    expect(chatGpt).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe("streamOutcome", () => {
  const frame = (data: unknown, event?: string) =>
    `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
  const responses = frame({ type: "response.output_text.delta", delta: "a" });
  const anthropic = frame({ type: "message_start", message: {} });
  const chat = frame({ choices: [{ delta: { content: "a" } }] });
  const gemini = frame({
    candidates: [{ content: { parts: [{ text: "a" }] } }],
  });

  it.each([
    [
      "OpenAI Responses",
      responses,
      frame({ type: "response.completed", response: {} }, "response.completed"),
    ],
    [
      "OpenAI Responses at its token limit",
      responses,
      frame({ type: "response.incomplete", response: {} }),
    ],
    ["ChatGPT plan", responses, frame({ type: "response.done" })],
    [
      "Anthropic Messages",
      anthropic,
      frame({ type: "message_stop" }, "message_stop"),
    ],
    ["Chat Completions", chat, frame("[DONE]")],
    [
      "Gemini",
      gemini,
      frame({ candidates: [{ content: {}, finishReason: "STOP" }] }),
    ],
  ])(
    "completes %s only on its whole closing frame",
    (_label, partial, closing) => {
      expect(streamOutcome(partial + closing)).toBe("complete");
      expect(streamOutcome((partial + closing).replaceAll("\n", "\r\n"))).toBe(
        "complete",
      );
      expect(streamOutcome(partial)).toBe("truncated");
      expect(streamOutcome(partial + closing.trimEnd())).toBe("truncated");
    },
  );

  it.each([
    ["an empty body", ""],
    [
      "a relay's [DONE] after unfinished typed events",
      responses + frame("[DONE]"),
    ],
    [
      "a relay's [DONE] after a Gemini delta without a finish reason",
      gemini + frame("[DONE]"),
    ],
    ["a relay's [DONE] after Anthropic events", anthropic + frame("[DONE]")],
    ["a [DONE] that answers nothing", frame("[DONE]")],
    [
      "an Anthropic close on an OpenAI Responses stream",
      responses + frame({ type: "message_stop" }, "message_stop"),
    ],
    [
      "an Anthropic close on a Gemini stream",
      gemini + frame({ type: "message_stop" }, "message_stop"),
    ],
    [
      "an Anthropic close on a Chat Completions stream",
      chat + frame({ type: "message_stop" }, "message_stop"),
    ],
    [
      "a Responses close on an Anthropic stream",
      anthropic + frame({ type: "response.completed", response: {} }),
    ],
    [
      "a Responses close with malformed JSON",
      responses + frame('{"type":"response.completed",', "response.completed"),
    ],
    [
      "an Anthropic close with malformed JSON",
      anthropic + frame('{"type":"message_stop"', "message_stop"),
    ],
    [
      "a close named only by its event line",
      responses + frame({}, "response.completed"),
    ],
    [
      "an empty Gemini finish reason",
      gemini + frame({ candidates: [{ content: {}, finishReason: "" }] }),
    ],
    [
      "text that quotes a closing event",
      frame({
        type: "response.output_text.delta",
        delta: '{"type":"response.completed"}',
      }),
    ],
  ])("treats %s as truncated", (_label, body) => {
    expect(streamOutcome(body)).toBe("truncated");
  });

  it("reads the protocol from the JSON when every event has a generic name", () => {
    const named = (data: unknown) => frame(data, "message");
    const partial = named({ type: "response.output_text.delta", delta: "a" });
    expect(streamOutcome(partial)).toBe("truncated");
    expect(streamOutcome(partial + named({ type: "response.completed" }))).toBe(
      "complete",
    );
  });

  it("ignores a relay's [DONE] after a finished typed stream", () => {
    const closed = [
      responses + frame({ type: "response.completed", response: {} }),
      anthropic + frame({ type: "message_stop" }, "message_stop"),
      gemini + frame({ candidates: [{ finishReason: "STOP" }] }),
    ];
    for (const body of closed)
      expect(streamOutcome(body + frame("[DONE]"))).toBe("complete");
  });

  it("reports a failure even when its frame is unfinished", () => {
    expect(
      streamOutcome(
        `${responses}data: {"type":"response.failed","response":{}}`,
      ),
    ).toBe("failed");
  });
});
