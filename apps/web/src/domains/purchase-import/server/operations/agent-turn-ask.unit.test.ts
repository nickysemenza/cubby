import { expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import { withIsolateActivity } from "~/server/observability/isolate-activity";

import { runAgentTurn } from "./agent-turn-ask";

const replay = vi.hoisted(() => ({ stored: false }));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the stub toggles a stored answer to cover replay without a database.
vi.mock("~/server/ai/direct-answer", () => ({
  withDirectAnswer: async (
    _db: unknown,
    kind: { produce: () => Promise<{ output: unknown }> },
  ) =>
    replay.stored
      ? { status: 200, body: "stored" }
      : (await kind.produce()).output,
}));

it("distinguishes a stored answer from a send without logging model content", async () => {
  const runId = crypto.randomUUID();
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
    replay.stored = true;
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
    replay.stored = false;
    sink.mockRestore();
  }
});
