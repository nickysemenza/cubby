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
  it("records usage for normal-sized requests", async () => {
    const recorder = createContextRecorder();
    const fetchFn = vi.fn(async () => sseResponse());
    const wrapped = withContextCapture(fetchFn, {
      recorder,
      scope: () => "scope-1",
    });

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

    const breakdown = recorder.take("scope-1");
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
    const wrapped = withContextCapture(fetchFn, {
      recorder,
      scope: () => "scope-large",
    });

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
      expect(recorder.take("scope-large")).toBeUndefined();
    } finally {
      parseSpy.mockRestore();
    }
  });
});
