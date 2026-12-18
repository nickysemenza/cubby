import { expect, it, vi } from "vite-plus/test";

import * as directAnswer from "~/server/ai/direct-answer";
import type { Database } from "~/server/db/database";
import { withIsolateActivity } from "~/server/observability/isolate-activity";

import { runAgentTurn } from "./agent-turn-ask";

it("distinguishes a stored answer from a send without logging model content", async () => {
  const runId = crypto.randomUUID();
  // A spy on the shared module, restored below, because the unit project
  // shares its module cache across files and a module mock would not hold.
  let stored = false;
  const directAnswerSpy = vi
    .spyOn(directAnswer, "withDirectAnswer")
    .mockImplementation(async (_db, spec, input, options) =>
      stored
        ? spec.output.parse({ status: 200, headers: {}, body: "stored" })
        : (
            await spec.produce(spec.input.parse(input), {
              runId: options?.runId ?? null,
              attributedRunId: options?.runId ?? null,
            })
          ).output,
    );
  const send = vi.fn(
    async () =>
      new Response("answer 🍎", { headers: { "x-provider": "test-header" } }),
  );
  const invoke = () =>
    withIsolateActivity(
      "purchase-agent.work",
      () =>
        runAgentTurn(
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
    stored = true;
    expect(await (await invoke()).text()).toBe("stored");
    expect(send).toHaveBeenCalledTimes(1);
    const rows = sink.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.scope === "isolate");
    expect(rows.map((row) => row.stage)).toEqual([
      "model.admission",
      "model.send",
      "model.headers",
      "model.buffered",
      "model.answer",
      "model.admission",
      "model.answer",
    ]);
    expect(rows[0]).toMatchObject({
      runId,
      requestBytes: 10,
      activeModelRequestBytes: 10,
    });
    expect(rows[3]).toMatchObject({ responseBytes: 11 });
    expect(rows[6]).toMatchObject({
      answerBytes: 6,
      activeModelRequestBytes: 0,
    });
    expect(JSON.stringify(rows)).not.toMatch(
      /input 🍊|answer 🍎|test-header|stored/,
    );
  } finally {
    directAnswerSpy.mockRestore();
    sink.mockRestore();
  }
});
