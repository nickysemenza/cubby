import { expect, it, vi } from "vite-plus/test";

import * as directAnswer from "~/server/ai/direct-answer";
import { refusedBeforeSending } from "~/server/ai/produce-ledger";
import type { Database } from "~/server/db/database";
import { createDatabase } from "~/server/db/database-runtime";
import { WorkDeferredError } from "~/server/errors/work-errors";
import { withIsolateActivity } from "~/server/observability/isolate-activity";

import { runAgentTurn } from "./agent-turn-ask";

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
            attributedRunId: options?.runId ?? null,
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
            attributedRunId: options?.runId ?? null,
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
            attributedRunId: options?.runId ?? null,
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
        attributedRunId: null,
      });
      stored.push(output);
      return spec.output.parse(output);
    });
  const overloaded = `event: response.created\ndata: {}\n\n${failure}\n\n`;
  // The model may quote such a line, also after U+2028, which JSON leaves as it is.
  const answer = `data: ${JSON.stringify({ type: "response.output_text.done", text: `\u2028${failure}` })}\n\n`;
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
