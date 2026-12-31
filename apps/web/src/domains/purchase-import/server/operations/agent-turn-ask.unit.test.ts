import { afterEach, expect, it, vi } from "vite-plus/test";

import { householdDateTime } from "~/lib/household-date";
import * as directAnswer from "~/server/ai/direct-answer";
import { refusedBeforeSending } from "~/server/ai/produce-ledger";
import type { Database } from "~/server/db/database";
import { createDatabase } from "~/server/db/database-runtime";
import {
  WorkDeferredError,
  WorkRetainedOriginalPendingError,
} from "~/server/errors/work-errors";
import { withIsolateActivity } from "~/server/observability/isolate-activity";

import {
  AGENT_TURN_CHUNK_IDLE_TIMEOUT_MS,
  AGENT_TURN_FIRST_BYTE_TIMEOUT_MS,
  AgentTurnStreamIncompleteError,
  AgentTurnStreamTimeoutError,
  coordinatorModelTurnDeferralUntil,
  runAgentTurn,
} from "./agent-turn-ask";

const COMPLETED =
  'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';

afterEach(() => {
  vi.useRealTimers();
});

/** Stores what a real Direct Answer would, and replays it. */
function answerStore() {
  const stored: unknown[] = [];
  const spy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementation(async (_db, spec, input) => {
      if (stored.length) return spec.output.parse(stored[0]);
      const { output } = await spec.produce(spec.input.parse(input), {
        runId: null,
      });
      stored.push(output);
      return spec.output.parse(output);
    });
  return { stored, restore: () => spy.mockRestore() };
}

it("hashes the model request into requestHash under promptVersion 2 without passing raw request", async () => {
  const runId = crypto.randomUUID();
  const captured: Array<{
    promptVersion: string;
    input: unknown;
  }> = [];
  const directAnswerSpy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementation(async (_db, spec, input) => {
      captured.push({
        promptVersion: spec.promptVersion,
        input,
      });
      spec.input.parse(input);
      return { status: 200, headers: {}, body: "ok" };
    });
  try {
    const run = (request: {
      a: number;
      b: { c: number; d: number };
      body: string;
    }) =>
      runAgentTurn(
        {} as Database,
        { runId, generation: "gen-hash", request },
        async () => new Response("ok"),
        async () => {},
      );
    await run({ a: 1, b: { c: 2, d: 3 }, body: "synthetic" });
    await run({ body: "synthetic", b: { d: 3, c: 2 }, a: 1 });
    await run({ a: 1, b: { c: 2, d: 4 }, body: "synthetic" });

    expect(captured).toHaveLength(3);
    for (const entry of captured) {
      expect(entry.promptVersion).toBe("2");
      expect(entry.input).not.toHaveProperty("request");
      expect(entry.input).toMatchObject({
        runId,
        generation: "gen-hash",
        requestHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      });
    }
    const hashes = captured.map(
      (entry) => (entry.input as { requestHash: string }).requestHash,
    );
    expect(hashes[0]).toBe(hashes[1]);
    expect(hashes[0]).not.toBe(hashes[2]);
  } finally {
    directAnswerSpy.mockRestore();
  }
});

it("replays a stored answer without sending again or logging model content", async () => {
  const runId = crypto.randomUUID();
  // A spy on the shared module, restored below, because the unit project
  // shares its module cache across files and a module mock would not hold.
  const directAnswerSpy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementationOnce(async (_db, spec, input, options) =>
      spec.output.parse(
        (
          await spec.produce(spec.input.parse(input), {
            runId: options?.runId ?? null,
          })
        ).output,
      ),
    )
    .mockResolvedValue({ status: 200, headers: {}, body: "stored" });
  const send = vi.fn(
    async () =>
      new Response("answer 🍎", { headers: { "x-provider": "test-header" } }),
  );
  const invoke = () =>
    withIsolateActivity(
      "purchase-agent.work",
      () =>
        runAgentTurn(
          // The spy stands in for the only database use on a successful turn.
          {} as Database,
          { runId, generation: "test", request: { body: "input 🍊" } },
          send,
          async () => {},
        ),
      runId,
    );
  const sink = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    expect(await (await invoke()).text()).toBe("answer 🍎");
    expect(await (await invoke()).text()).toBe("stored");
    expect(send).toHaveBeenCalledTimes(1);
    const rows = sink.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.scope === "isolate");
    const at = (stage: string) => rows.filter((row) => row.stage === stage);
    expect(at("model.send")).toHaveLength(1);
    expect(at("model.buffered")).toMatchObject([{ responseBytes: 11 }]);
    const admitted = { runId, requestBytes: 10, activeModelRequestBytes: 10 };
    expect(at("model.admission")).toMatchObject([admitted, admitted]);
    expect(at("model.answer")).toMatchObject([
      { answerBytes: 11, activeModelRequestBytes: 0 },
      { answerBytes: 6, activeModelRequestBytes: 0 },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(
      /input 🍊|answer 🍎|stored|test-header/,
    );
  } finally {
    directAnswerSpy.mockRestore();
    sink.mockRestore();
  }
});

it.each([400, 402, 403, 429])(
  "returns an unstored HTTP %s refusal directly to the ladder without querying Run state",
  async (status) => {
    const runId = crypto.randomUUID();
    const throwingDb = createDatabase(() => {
      throw new Error("Failed turn must not query Run state");
    });
    const directAnswerSpy = vi
      .spyOn(directAnswer, "withDirectAnswer")
      .mockImplementationOnce(async (_db, spec, input, options) => {
        const outcome = await (
          await import("~/server/ai/produce-ledger")
        ).runProduce(() =>
          spec.produce(spec.input.parse(input), {
            runId: options?.runId ?? null,
          }),
        );
        if (outcome.status === "failed") throw outcome.error;
        return spec.output.parse(outcome.value.output);
      });
    try {
      const response = await runAgentTurn(
        throwingDb,
        { runId, generation: "gen-1", request: { body: "{}" } },
        async () =>
          new Response('{"error":{"code":"credit_balance_exhausted"}}', {
            status,
            headers: { "x-refusal": "preserved" },
          }),
        async () => {},
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("x-refusal")).toBe("preserved");
      expect(await response.text()).toBe(
        '{"error":{"code":"credit_balance_exhausted"}}',
      );
    } finally {
      directAnswerSpy.mockRestore();
    }
  },
);

it.each(["provider_capacity", "rate_limit"] as const)(
  "preserves a transport's declared %s wait across a wrapped 502 response",
  async (reason) => {
    const runId = crypto.randomUUID();
    const until = new Date(Date.now() + 30_000);
    const directAnswerSpy = vi
      .spyOn(directAnswer, "withDirectAnswer")
      .mockImplementationOnce(async (_db, spec, input, options) => {
        const outcome = await (
          await import("~/server/ai/produce-ledger")
        ).runProduce(() =>
          spec.produce(spec.input.parse(input), {
            runId: options?.runId ?? null,
          }),
        );
        if (outcome.status === "failed") throw outcome.error;
        return spec.output.parse(outcome.value.output);
      });
    try {
      await expect(
        runAgentTurn(
          {} as Database,
          { runId, generation: "gen-1", request: { body: "{}" } },
          async () => {
            refusedBeforeSending(
              new Error("admission wait"),
              new WorkDeferredError("wait", until, reason),
            );
            return Response.json(
              { error: { type: "cubby_transport_failed", message: "wait" } },
              { status: 502 },
            );
          },
          async () => {},
        ),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof WorkDeferredError &&
          error.reason === reason &&
          error.until.getTime() === until.getTime(),
      );
    } finally {
      directAnswerSpy.mockRestore();
    }
  },
);

it.each([
  'event: error\ndata: {"type":"error","message":"overloaded"}',
  'data: {"type":"response.failed","response":{"error":{"message":"overloaded"}}}',
  'data: {"error":{"message":"overloaded"}}',
  'data: {"sequence_number":3,"type":"response.failed","response":{}}',
  `data: {"type":"response.failed","response":{"instructions":"${"x".repeat(20_000)}"}}`,
])("sends the turn again after a 200 whose stream says %j", async (failure) => {
  const stored: unknown[] = [];
  const directAnswerSpy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementation(async (_db, spec, input) => {
      if (stored.length) return spec.output.parse(stored[0]);
      const { output } = await spec.produce(spec.input.parse(input), {
        runId: null,
      });
      stored.push(output);
      return spec.output.parse(output);
    });
  const overloaded = `event: response.created\ndata: {}\n\n${failure}\n\n`;
  // The model may quote such a line, also after U+2028, which JSON leaves as it is.
  const answer = `data: ${JSON.stringify({ type: "response.output_text.done", text: `\u2028${failure}` })}\n\n${COMPLETED}`;
  const send = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(new Response(overloaded))
    .mockResolvedValueOnce(new Response(answer));
  const runId = crypto.randomUUID();
  const turn = async () =>
    (
      await runAgentTurn(
        {} as Database,
        { runId, generation: "gen-1", request: { body: "{}" } },
        send,
        async () => {},
      )
    ).text();
  try {
    expect(await turn()).toBe(overloaded);
    expect(await turn()).toBe(answer);
    expect(await turn()).toBe(answer);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    directAnswerSpy.mockRestore();
  }
});

it("aborts upstream, cancels reader, and never persists an Answer when no first byte arrives within 90s", async () => {
  vi.useFakeTimers();
  const stored: unknown[] = [];
  const directAnswerSpy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementation(async (_db, spec, input) => {
      const { output } = await spec.produce(spec.input.parse(input), {
        runId: null,
      });
      stored.push(output);
      return spec.output.parse(output);
    });
  let capturedSignal: AbortSignal | undefined;
  let streamCancelled = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const runId = crypto.randomUUID();

  try {
    const promise = runAgentTurn(
      {} as Database,
      { runId, generation: "gen-fb", request: { body: "{}" } },
      async (signal) => {
        capturedSignal = signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(body, { status: 200 });
      },
      async () => {},
    );
    const capturedError = promise.then(
      () => null,
      (error: unknown) => error,
    );

    // Headers arrive immediately; an empty chunk at 50s must NOT clear the 90s first-byte deadline.
    await vi.advanceTimersByTimeAsync(50_000);
    streamController?.enqueue(new Uint8Array(0));
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(40_000);
    const error = await capturedError;
    expect(error).toBeInstanceOf(AgentTurnStreamTimeoutError);
    expect(error).toMatchObject({
      phase: "first_byte",
      timeoutMs: AGENT_TURN_FIRST_BYTE_TIMEOUT_MS,
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(streamCancelled).toBe(true);
    expect(stored).toHaveLength(0);
  } finally {
    directAnswerSpy.mockRestore();
  }
});

it("resets the 60s inter-chunk idle timer on non-empty chunks, times out mid-stream without persisting a truncated 200, and replays once healthy", async () => {
  vi.useFakeTimers();
  const stored: unknown[] = [];
  const directAnswerSpy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementation(async (_db, spec, input) => {
      if (stored.length) return spec.output.parse(stored[0]);
      const { output } = await spec.produce(spec.input.parse(input), {
        runId: null,
      });
      stored.push(output);
      return spec.output.parse(output);
    });
  let capturedSignal: AbortSignal | undefined;
  let streamCancelled = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  const runId = crypto.randomUUID();

  try {
    const stalledPromise = runAgentTurn(
      {} as Database,
      { runId, generation: "gen-idle", request: { body: "{}" } },
      async (signal) => {
        capturedSignal = signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(body, { status: 200 });
      },
      async () => {},
    );
    const capturedError = stalledPromise.then(
      () => null,
      (error: unknown) => error,
    );

    // First byte arrives at 30s (clears 90s first-byte timer, starts 60s idle timer).
    await vi.advanceTimersByTimeAsync(30_000);
    streamController?.enqueue(encoder.encode("data: part-1\n\n"));

    // Second chunk arrives 45s later (resets 60s idle timer -> total elapsed 75s).
    await vi.advanceTimersByTimeAsync(45_000);
    streamController?.enqueue(encoder.encode("data: part-2\n\n"));
    expect(capturedSignal?.aborted).toBe(false);

    // An empty chunk at +30s must NOT reset the 60s idle timer.
    await vi.advanceTimersByTimeAsync(30_000);
    streamController?.enqueue(new Uint8Array(0));
    expect(capturedSignal?.aborted).toBe(false);

    // 30s later (60s after last non-empty chunk) -> chunk_idle timeout fires.
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await capturedError;
    expect(error).toBeInstanceOf(AgentTurnStreamTimeoutError);
    expect(error).toMatchObject({
      phase: "chunk_idle",
      timeoutMs: AGENT_TURN_CHUNK_IDLE_TIMEOUT_MS,
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(streamCancelled).toBe(true);
    expect(stored).toHaveLength(0);

    const healthy = `data: ok 🍎\n\n${COMPLETED}`;
    // Follow-up attempt with split multi-byte UTF-8 succeeds and is durably replayed.
    const emojiBytes = encoder.encode(healthy);
    const splitAt = emojiBytes.indexOf(0xf0) + 2; // split 4-byte UTF-8 emoji in half
    const sendHealthy = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(emojiBytes.subarray(0, splitAt));
          controller.enqueue(emojiBytes.subarray(splitAt));
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    });

    const firstHealthy = await runAgentTurn(
      {} as Database,
      { runId, generation: "gen-idle", request: { body: "{}" } },
      sendHealthy,
      async () => {},
    );
    expect(await firstHealthy.text()).toBe(healthy);
    expect(stored).toHaveLength(1);

    const replayed = await runAgentTurn(
      {} as Database,
      { runId, generation: "gen-idle", request: { body: "{}" } },
      sendHealthy,
      async () => {},
    );
    expect(await replayed.text()).toBe(healthy);
    expect(sendHealthy).toHaveBeenCalledTimes(1);
  } finally {
    directAnswerSpy.mockRestore();
  }
});

it("propagates external abort to upstream signal and cancels reader without persisting", async () => {
  const stored: unknown[] = [];
  const directAnswerSpy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementation(async (_db, spec, input) => {
      const { output } = await spec.produce(spec.input.parse(input), {
        runId: null,
      });
      stored.push(output);
      return spec.output.parse(output);
    });
  const external = new AbortController();
  const streamStarted = Promise.withResolvers<void>();
  let upstreamSignal: AbortSignal | undefined;
  let cancelled = false;
  try {
    const promise = runAgentTurn(
      {} as Database,
      {
        runId: crypto.randomUUID(),
        generation: "gen-abort",
        request: { body: "{}" },
      },
      async (signal) => {
        upstreamSignal = signal;
        return new Response(
          new ReadableStream<Uint8Array>({
            start() {
              streamStarted.resolve();
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        );
      },
      async () => {},
      { signal: external.signal },
    );
    await streamStarted.promise;
    await Promise.resolve();
    const reason = new Error("caller cancelled");
    external.abort(reason);
    await expect(promise).rejects.toBe(reason);
    expect(upstreamSignal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(stored).toHaveLength(0);
  } finally {
    directAnswerSpy.mockRestore();
  }
});

it("defers coordinator model turns on both rate_limit and provider_capacity (clamped >= 15s and across quiet hours)", () => {
  const noonPt = householdDateTime("2026-12-08", 12 * 60).getTime();
  expect(
    coordinatorModelTurnDeferralUntil(
      new WorkDeferredError("429", new Date(noonPt + 45_000), "rate_limit"),
      WorkDeferredError,
      noonPt,
    )?.getTime(),
  ).toBe(noonPt + 45_000);

  // Epoch-0 capacity wait clamps to at least 15s.
  expect(
    coordinatorModelTurnDeferralUntil(
      new WorkRetainedOriginalPendingError(),
      WorkDeferredError,
      noonPt,
    )?.getTime(),
  ).toBe(noonPt + 15_000);

  // ADR 0030: rate_limit during quiet hours (01:00 PT) parks until 07:00 PT.
  const oneAmPt = householdDateTime("2026-12-08", 1 * 60).getTime();
  const sevenAmPt = householdDateTime("2026-12-08", 7 * 60).getTime();
  expect(
    coordinatorModelTurnDeferralUntil(
      new WorkDeferredError("429", new Date(oneAmPt + 30_000), "rate_limit"),
      WorkDeferredError,
      oneAmPt,
    )?.getTime(),
  ).toBe(sevenAmPt);

  // Funding windows stay on their specialized path (returns null).
  expect(
    coordinatorModelTurnDeferralUntil(
      new WorkDeferredError(
        "funding",
        new Date(noonPt + 60_000),
        "ai_funding_window",
      ),
      WorkDeferredError,
      noonPt,
    ),
  ).toBeNull();
});

const delta =
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n';

it.each([
  ["a clean end after a delta", delta, "text/event-stream"],
  ["a clean end after a delta under another MIME type", delta, "text/plain"],
  [
    "an unfinished completion frame",
    `${delta}${COMPLETED.trimEnd()}`,
    "text/event-stream",
  ],
  [
    "a frame cut inside its JSON",
    `${delta}data: {"type":"response.comp`,
    "text/event-stream",
  ],
  [
    "a Gemini delta closed only by [DONE]",
    'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\ndata: [DONE]\n\n',
    "text/event-stream",
  ],
  [
    "a Responses delta closed by an Anthropic event",
    `${delta}event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    "text/event-stream",
  ],
  [
    "a completion event with malformed JSON",
    `${delta}event: response.completed\ndata: {"type":"response.completed",\n\n`,
    "text/event-stream",
  ],
  ["an empty stream", "", "text/event-stream"],
  ["an empty body with no MIME type", "", null],
  ["only comments", ": keep-alive\n\n", "text/event-stream"],
])(
  "stores nothing after %s, then keeps the finished answer",
  async (_label, body, contentType) => {
    const { stored, restore } = answerStore();
    const send = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(new TextEncoder().encode(body), {
          status: 200,
          headers: contentType ? { "content-type": contentType } : {},
        }),
      )
      .mockResolvedValueOnce(new Response(`${delta}${COMPLETED}`));
    const runId = crypto.randomUUID();
    const turn = () =>
      runAgentTurn(
        {} as Database,
        { runId, generation: "gen-eof", request: { body: "{}" } },
        send,
        async () => {},
      );
    try {
      await expect(turn()).rejects.toBeInstanceOf(
        AgentTurnStreamIncompleteError,
      );
      expect(stored).toHaveLength(0);
      expect(await (await turn()).text()).toBe(`${delta}${COMPLETED}`);
      expect(await (await turn()).text()).toBe(`${delta}${COMPLETED}`);
      expect(stored).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  },
);

it("still times out when the upstream reader's cancel never settles", async () => {
  vi.useFakeTimers();
  const { stored, restore } = answerStore();
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  try {
    const settled = vi.fn();
    void runAgentTurn(
      {} as Database,
      {
        runId: crypto.randomUUID(),
        generation: "gen-cancel",
        request: { body: "{}" },
      },
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(delta));
            },
            cancel,
          }),
        ),
      async () => {},
    ).catch(settled);
    await vi.advanceTimersByTimeAsync(AGENT_TURN_CHUNK_IDLE_TIMEOUT_MS);
    expect(cancel).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.any(AgentTurnStreamTimeoutError),
    );
    expect(stored).toHaveLength(0);
  } finally {
    restore();
  }
});
