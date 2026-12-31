import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PURCHASE_AGENT_TURN_FEATURE } from "~/domains/run/server/repo/run-work-retirement";
import { householdDateTime } from "~/lib/household-date";
import * as directAnswer from "~/server/ai/direct-answer";
import {
  insideProduce,
  recordProducedCost,
  refusedBeforeSending,
} from "~/server/ai/produce-ledger";
import * as modelAnswer from "~/server/ai/repo/model-answer";
import { setCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { createDatabase } from "~/server/db/database-runtime";
import * as requestScope from "~/server/db/request-scope";
import { withErrorReporting } from "~/server/errors/report-error";
import {
  WorkDeferredError,
  WorkRetainedOriginalPendingError,
} from "~/server/errors/work-errors";
import { createMemoryR2Bucket } from "~/server/generic/blob-storage/repo/memory-r2-bucket";
import { withIsolateActivity } from "~/server/observability/isolate-activity";

import {
  AGENT_TURN_CHUNK_IDLE_TIMEOUT_MS,
  AGENT_TURN_FIRST_BYTE_TIMEOUT_MS,
  AgentTurnStreamIncompleteError,
  AgentTurnStreamTimeoutError,
  agentTurnCacheKey,
  agentTurnInputHash,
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

describe("R2-backed replay cache", () => {
  afterEach(() => {
    setCfEnv(undefined);
    vi.restoreAllMocks();
  });

  it("validates runId UUID (strict RFC 4122) and 64-hex inputHash to block key traversal", () => {
    const runId = crypto.randomUUID();
    const validHash = "a".repeat(64);
    expect(agentTurnCacheKey(runId, validHash)).toBe(
      `agent-turns/${runId}/${validHash}.json.gz`,
    );

    expect(() => agentTurnCacheKey("../escape", validHash)).toThrow(
      /Invalid runId/i,
    );
    expect(() => agentTurnCacheKey(`${runId}/extra`, validHash)).toThrow(
      /Invalid runId/i,
    );
    expect(() =>
      agentTurnCacheKey("11111111-1111-0111-0111-111111111111", validHash),
    ).toThrow(/Invalid runId/i);
    expect(() => agentTurnCacheKey(runId, "../escape")).toThrow(
      /Invalid inputHash/i,
    );
    expect(() => agentTurnCacheKey(runId, "A".repeat(64))).toThrow(
      /Invalid inputHash/i,
    );
    expect(() => agentTurnCacheKey(runId, "a".repeat(63))).toThrow(
      /Invalid inputHash/i,
    );
  });

  it("caches gzipped turn output in R2 on miss, releases DB pool on R2 I/O, and replays with zero send calls or DB queries", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-r2-hit";
    const request = { body: "synthetic prompt payload" };
    const { bucket, store } = createMemoryR2Bucket();
    const putSpy = vi.spyOn(bucket, "put");
    const getSpy = vi.spyOn(bucket, "get");
    const releaseSpy = vi.spyOn(requestScope, "withInvocationDbReleased");
    const readNewestSpy = vi
      .spyOn(modelAnswer, "readNewestAnswer")
      .mockResolvedValue(undefined);
    const insertSpy = vi.spyOn(modelAnswer, "insertAnswer");
    const directAnswerSpy = vi.spyOn(directAnswer, "withDirectAnswer");

    let observedInsideProduce = false;
    const send = vi.fn(async () => {
      observedInsideProduce = insideProduce();
      recordProducedCost(Promise.resolve(0.0025));
      return new Response("synthetic model answer", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "x-provider": "synthetic",
          "set-cookie": "secret=drop-me",
        },
      });
    });

    // First call: R2 miss -> Neon miss -> send() -> gzipped R2 put (zero Neon Answer writes).
    setCfEnv(fromPartial<Env>({ ARCHIVE_BUCKET: bucket }));
    const first = await runAgentTurn(
      {} as Database,
      { runId, generation, request },
      send,
      async () => {},
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("x-provider")).toBe("synthetic");
    expect(first.headers.get("set-cookie")).toBeNull();
    expect(await first.text()).toBe("synthetic model answer");
    expect(observedInsideProduce).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(readNewestSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy).not.toHaveBeenCalled();
    expect(directAnswerSpy).not.toHaveBeenCalled();
    // Released DB pool for: R2 get + model send + R2 put.
    expect(releaseSpy).toHaveBeenCalledTimes(3);

    const expectedHash = await agentTurnInputHash({
      runId,
      generation,
      request,
    });
    const expectedKey = agentTurnCacheKey(runId, expectedHash);
    const stored = store.get(expectedKey);
    expect(stored).toBeDefined();
    // Gzip magic bytes 0x1f 0x8b
    expect(stored?.bytes[0]).toBe(0x1f);
    expect(stored?.bytes[1]).toBe(0x8b);
    expect(putSpy).toHaveBeenCalledWith(
      expectedKey,
      expect.any(Uint8Array),
      expect.objectContaining({
        httpMetadata: {
          contentType: "application/json",
          contentEncoding: "gzip",
        },
        customMetadata: expect.objectContaining({
          feature: PURCHASE_AGENT_TURN_FEATURE,
          runId,
          generation,
        }),
        onlyIf: { etagDoesNotMatch: "*" },
      }),
    );

    // Second call: R2 hit with zero send() calls, zero Postgres queries, and DB pool released.
    const throwingDb = createDatabase(() => {
      throw new Error("R2 hit must not touch Postgres");
    });
    readNewestSpy.mockClear();
    releaseSpy.mockClear();
    const second = await runAgentTurn(
      throwingDb,
      { runId, generation, request },
      send,
      async () => {
        throw new Error("R2 hit must not run fence");
      },
    );
    expect(second.status).toBe(200);
    expect(second.headers.get("x-provider")).toBe("synthetic");
    expect(await second.text()).toBe("synthetic model answer");
    expect(send).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(readNewestSpy).not.toHaveBeenCalled();
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it("enforces first-writer-wins when concurrent producers race on the same cache miss", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-race";
    const request = { body: "concurrent prompt" };
    const { bucket, store } = createMemoryR2Bucket();
    vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(undefined);

    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let secondEntered!: () => void;
    const secondEnteredPromise = new Promise<void>((resolve) => {
      secondEntered = resolve;
    });

    const firstTurn = runAgentTurn(
      {} as Database,
      { runId, generation, request },
      async () => {
        firstEntered();
        await secondEnteredPromise;
        return new Response("winner answer", {
          status: 200,
          headers: { "x-producer": "first" },
        });
      },
      async () => {},
      { bucket },
    );

    const secondTurn = runAgentTurn(
      {} as Database,
      { runId, generation, request },
      async () => {
        await firstEnteredPromise;
        secondEntered();
        await secondGate;
        return new Response("slower answer", {
          status: 200,
          headers: { "x-producer": "second" },
        });
      },
      async () => {},
      { bucket },
    );

    const firstRes = await firstTurn;
    expect(await firstRes.text()).toBe("winner answer");
    expect(firstRes.headers.get("x-producer")).toBe("first");

    releaseSecond();
    const secondRes = await secondTurn;
    // Slower producer returns the winning stored answer and does NOT overwrite it.
    expect(await secondRes.text()).toBe("winner answer");
    expect(secondRes.headers.get("x-producer")).toBe("first");
    expect(store.size).toBe(1);
  });

  it("does not overwrite an existing valid R2 answer after a transient get failure", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-transient-get";
    const request = { body: "prompt" };
    const { bucket } = createMemoryR2Bucket();
    vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // Populate the winning answer first.
    const seeded = await runAgentTurn(
      {} as Database,
      { runId, generation, request },
      async () => new Response("original winner", { status: 200 }),
      async () => {},
      { bucket },
    );
    expect(await seeded.text()).toBe("original winner");

    // Next call suffers a transient R2 get error, produces a new answer, loses conditional put,
    // and returns the preserved original winner.
    const origGet = bucket.get.bind(bucket);
    const getSpy = vi
      .spyOn(bucket, "get")
      .mockRejectedValueOnce(new Error("transient R2 get 503"))
      .mockImplementation(origGet);

    const recovered = await runAgentTurn(
      {} as Database,
      { runId, generation, request },
      async () => new Response("duplicate answer", { status: 200 }),
      async () => {},
      { bucket },
    );
    expect(await recovered.text()).toBe("original winner");
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it("falls back to legacy Neon Answer row when R2 misses", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-legacy";
    const request = { body: "legacy request" };
    const { bucket, store } = createMemoryR2Bucket();
    const expectedHash = await agentTurnInputHash({
      runId,
      generation,
      request,
    });

    const readNewestSpy = vi
      .spyOn(modelAnswer, "readNewestAnswer")
      .mockResolvedValue(
        fromPartial<Awaited<ReturnType<typeof modelAnswer.readNewestAnswer>>>({
          inputHash: expectedHash,
          output: {
            status: 200,
            headers: { "x-source": "legacy-neon" },
            body: "legacy neon answer",
          },
        }),
      );
    const send = vi.fn(async () => new Response("should not be sent"));

    const response = await runAgentTurn(
      {} as Database,
      { runId, generation, request },
      send,
      async () => {
        throw new Error("Legacy Neon hit must not run fence");
      },
      { bucket },
    );

    expect(readNewestSpy).toHaveBeenCalledWith(expect.anything(), expectedHash);
    expect(send).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-source")).toBe("legacy-neon");
    expect(await response.text()).toBe("legacy neon answer");
  });

  it("never writes non-ok, WorkDeferredError, or fenced failures to R2", async () => {
    const runId = crypto.randomUUID();
    const { bucket, store } = createMemoryR2Bucket();
    const putSpy = vi.spyOn(bucket, "put");
    vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(undefined);

    // 1. Non-ok HTTP refusal (ModelTurnResponseError)
    const refused = await runAgentTurn(
      {} as Database,
      { runId, generation: "gen-fail-429", request: { body: "a" } },
      async () =>
        new Response('{"error":{"type":"rate_limited"}}', {
          status: 429,
          headers: { "x-refusal": "kept" },
        }),
      async () => {},
      { bucket },
    );
    expect(refused.status).toBe(429);
    expect(refused.headers.get("x-refusal")).toBe("kept");
    expect(putSpy).not.toHaveBeenCalled();
    expect(store.size).toBe(0);

    // 2. Declared WorkDeferredError (rate_limit)
    const until = new Date(Date.now() + 30_000);
    await expect(
      runAgentTurn(
        {} as Database,
        { runId, generation: "gen-fail-defer", request: { body: "b" } },
        async () => {
          refusedBeforeSending(
            new Error("rate limited"),
            new WorkDeferredError("wait", until, "rate_limit"),
          );
          return Response.json({ error: "rate_limit" }, { status: 502 });
        },
        async () => {},
        { bucket },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkDeferredError && error.reason === "rate_limit",
    );
    expect(putSpy).not.toHaveBeenCalled();
    expect(store.size).toBe(0);

    // 3. Funding window refusal converts to 403 without writing R2
    const fundingRefused = await runAgentTurn(
      {} as Database,
      { runId, generation: "gen-fail-funding", request: { body: "c" } },
      async () => {
        throw new WorkDeferredError(
          "funding window closed",
          until,
          "ai_funding_window",
        );
      },
      async () => {},
      { bucket },
    );
    expect(fundingRefused.status).toBe(403);
    expect(putSpy).not.toHaveBeenCalled();
    expect(store.size).toBe(0);

    // 4. Lost dispatch fence fails without calling send or writing R2
    const sendAfterFence = vi.fn(async () => new Response("never"));
    await expect(
      runAgentTurn(
        {} as Database,
        { runId, generation: "gen-fail-fence", request: { body: "d" } },
        sendAfterFence,
        async () => {
          throw new Error("claim lapsed");
        },
        { bucket },
      ),
    ).rejects.toThrow("claim lapsed");
    expect(sendAfterFence).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("returns the already-paid model response cleanly when R2 put throws transiently", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-put-fail";
    const { bucket } = createMemoryR2Bucket();
    const putError = new Error("R2 transient 503");
    const putSpy = vi.spyOn(bucket, "put").mockRejectedValueOnce(putError);
    vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(undefined);
    const capture = vi.fn(() => "evt-r2-put");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const send = vi.fn(
      async () =>
        new Response("paid synthetic answer", {
          status: 200,
          headers: { "x-paid": "yes" },
        }),
    );

    const response = await withErrorReporting(
      () =>
        runAgentTurn(
          {} as Database,
          { runId, generation, request: { body: "prompt" } },
          send,
          async () => {},
          { bucket },
        ),
      undefined,
      capture,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-paid")).toBe("yes");
    expect(await response.text()).toBe("paid synthetic answer");
    expect(send).toHaveBeenCalledTimes(1);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(
      putError,
      expect.objectContaining({
        tags: expect.objectContaining({
          operation: "purchase-agent-turn-r2-cache",
          stage: "put",
        }),
      }),
    );
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(
      "paid synthetic answer",
    );
  });

  it.each([
    ["truncated gzip", new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff])],
    ["invalid JSON", new TextEncoder().encode("{not valid json")],
    [
      "schema-invalid JSON",
      new TextEncoder().encode(JSON.stringify({ status: "bad", body: 123 })),
    ],
    [
      "out-of-range status 999",
      new TextEncoder().encode(
        JSON.stringify({ status: 999, headers: {}, body: "bad" }),
      ),
    ],
    [
      "null-body status 204 with body",
      new TextEncoder().encode(
        JSON.stringify({ status: 204, headers: {}, body: "illegal" }),
      ),
    ],
    [
      "cached 500 error response",
      new TextEncoder().encode(
        JSON.stringify({ status: 500, headers: {}, body: "boom" }),
      ),
    ],
    [
      "empty 200 response",
      new TextEncoder().encode(
        JSON.stringify({ status: 200, headers: {}, body: "   " }),
      ),
    ],
    [
      "invalid header name",
      new TextEncoder().encode(
        JSON.stringify({
          status: 200,
          headers: { "bad header": "value" },
          body: "ok",
        }),
      ),
    ],
  ])(
    "treats corrupt or unusable R2 payload (%s) as a cache miss and repairs it atomically",
    async (_label, corruptBytes) => {
      const runId = crypto.randomUUID();
      const generation = "gen-corrupt";
      const request = { body: "prompt" };
      const { bucket, store } = createMemoryR2Bucket();
      const expectedHash = await agentTurnInputHash({
        runId,
        generation,
        request,
      });
      const expectedKey = agentTurnCacheKey(runId, expectedHash);
      store.set(expectedKey, {
        bytes: new Uint8Array(corruptBytes),
        etag: "corrupt-etag-1",
        uploaded: new Date(),
      });

      vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(undefined);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const send = vi.fn(
        async () => new Response("recovered model answer", { status: 200 }),
      );

      const first = await runAgentTurn(
        {} as Database,
        { runId, generation, request },
        send,
        async () => {},
        { bucket },
      );
      expect(await first.text()).toBe("recovered model answer");
      expect(send).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalled();

      // Next call should replay the repaired R2 entry without invoking send().
      const second = await runAgentTurn(
        {} as Database,
        { runId, generation, request },
        send,
        async () => {},
        { bucket },
      );
      expect(await second.text()).toBe("recovered model answer");
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("never leaks corrupt payload content into warning logs", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-redact-corrupt";
    const request = { body: "prompt" };
    const { bucket, store } = createMemoryR2Bucket();
    const expectedHash = await agentTurnInputHash({
      runId,
      generation,
      request,
    });
    const expectedKey = agentTurnCacheKey(runId, expectedHash);
    const sensitiveBody = "SENSITIVE_PRIVATE_MODEL_TOKEN_98765";
    store.set(expectedKey, {
      bytes: new Uint8Array(new TextEncoder().encode(sensitiveBody)),
      etag: "corrupt-etag-redact",
      uploaded: new Date(),
    });

    vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await runAgentTurn(
      {} as Database,
      { runId, generation, request },
      async () => new Response("fresh answer", { status: 200 }),
      async () => {},
      { bucket },
    );
    expect(await response.text()).toBe("fresh answer");
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(sensitiveBody);
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('"reason":"json"');
  });

  it("rejects unusable stored answers on the legacy withDirectAnswer fallback path", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-legacy-accepts";
    const request = { body: "prompt" };
    const expectedHash = await agentTurnInputHash({
      runId,
      generation,
      request,
    });
    vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(
      fromPartial<Awaited<ReturnType<typeof modelAnswer.readNewestAnswer>>>({
        inputHash: expectedHash,
        output: {
          status: 500,
          headers: {},
          body: "corrupt cached error",
        },
      }),
    );
    vi.spyOn(modelAnswer, "insertAnswer").mockResolvedValue(true);

    const send = vi.fn(
      async () => new Response("fresh non-r2 answer", { status: 200 }),
    );
    const response = await runAgentTurn(
      {} as Database,
      { runId, generation, request },
      send,
      async () => {},
      { bucket: null },
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("fresh non-r2 answer");
  });
});
