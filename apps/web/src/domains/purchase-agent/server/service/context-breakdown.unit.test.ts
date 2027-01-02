import { describe, expect, it, vi } from "vite-plus/test";

import { createContextRecorder, withContextCapture } from "./context-breakdown";

const sseResponse = () =>
  new Response(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        usage: {
          input_tokens: 120,
          input_tokens_details: { cached_tokens: 20 },
        },
      },
    })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

describe("withContextCapture", () => {
  it("accounts for discovered tools as schemas rather than conversation", async () => {
    const recorder = createContextRecorder();
    const wrapped = withContextCapture(async () => sseResponse(), recorder);
    await wrapped("https://example.invalid/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "synthetic-model",
        input: [
          { type: "additional_tools", tools: [{ name: "first_tool" }] },
          { type: "tool_search_output", tools: [{ name: "second_tool" }] },
        ],
      }),
    });
    await recorder.settled();
    const sections = recorder.take()?.calls[0]?.sections;
    expect(sections?.agentToolSchemas).toBeGreaterThan(0);
    expect(sections?.conversation).toBe(0);
  });

  it("records usage for normal-sized requests", async () => {
    const recorder = createContextRecorder();
    const fetchFn = vi.fn(async () => sseResponse());
    const wrapped = withContextCapture(fetchFn, recorder);

    const body = JSON.stringify({
      model: "synthetic-model",
      input: [{ role: "user", content: "Synthetic prompt" }],
    });
    const response = await wrapped("https://example.invalid/responses", {
      method: "POST",
      body,
    });
    expect(await response.text()).toContain("response.completed");
    await recorder.settled();

    const breakdown = recorder.take();
    expect(breakdown?.calls).toHaveLength(1);
    expect(breakdown?.calls[0]).toMatchObject({
      model: "synthetic-model",
      inputTokens: 120,
      cachedTokens: 20,
      estimated: false,
    });
  });

  it("skips parsing requests larger than 1,000,000 characters without affecting the underlying fetch", async () => {
    const recorder = createContextRecorder();
    const original = sseResponse();
    const fetchFn = vi.fn(async () => original);
    const parseSpy = vi.spyOn(JSON, "parse");
    const wrapped = withContextCapture(fetchFn, recorder);

    const body = JSON.stringify({
      model: "synthetic-model",
      input: [{ role: "user", content: "A".repeat(1_000_001) }],
    });
    try {
      const response = await wrapped("https://example.invalid/responses", {
        method: "POST",
        body,
      });
      expect(response).toBe(original);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(parseSpy).not.toHaveBeenCalled();
      expect(recorder.take()).toBeUndefined();
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("extracts usage from SSE streams that start with event: lines", async () => {
    const recorder = createContextRecorder();
    const response = new Response(
      [
        "event: message_start",
        `data: ${JSON.stringify({
          type: "message_start",
          message: {
            usage: {
              input_tokens: 45,
              cache_read_input_tokens: 15,
              cache_creation_input_tokens: 5,
            },
          },
        })}`,
        "",
        "event: message_stop",
        'data: {"type":"message_stop"}',
        "",
      ].join("\n"),
      { headers: { "content-type": "text/event-stream" } },
    );
    const wrapped = withContextCapture(async () => response, recorder);
    await wrapped("https://example.invalid/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "synthetic-anthropic",
        messages: [{ role: "user", content: "Synthetic prompt" }],
      }),
    });
    await recorder.settled();
    expect(recorder.take()?.calls[0]).toMatchObject({
      model: "synthetic-anthropic",
      inputTokens: 65,
      cachedTokens: 15,
      estimated: false,
    });
  });
});
