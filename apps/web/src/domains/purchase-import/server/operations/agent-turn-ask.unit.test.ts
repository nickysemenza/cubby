import { expect, it, vi } from "vite-plus/test";

import * as directAnswer from "~/server/ai/direct-answer";
import type { Database } from "~/server/db/database";
import { withIsolateActivity } from "~/server/observability/isolate-activity";

import { runAgentTurn } from "./agent-turn-ask";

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
