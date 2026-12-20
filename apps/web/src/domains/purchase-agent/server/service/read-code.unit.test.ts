import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { readCodeExtension } from "./read-code";
import { ScriptAdmission } from "./tool-protocol";

const vm = vi.hoisted(() => vi.fn());
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the third-party codemode VM has no injection seam; the stub replays a journal without executing reads.
vi.mock("@earendil-works/pi-durable/codemode", () => ({
  CodemodeStoreDoc: {},
  createCodemodeExtension: () => ({ tools: [{ execute: vm }] }),
}));

it.each(["purchase_repair", "mail_import", "photo_inventory"] as const)(
  "sets Code Mode visibility for %s",
  (purpose) => {
    const tool = readCodeExtension(fromPartial({}), purpose, () => "saved")
      .tools?.[0];
    expect(tool).toBeDefined();
    expect(tool?.deferred).toBe(
      purpose === "purchase_repair" ? undefined : true,
    );
  },
);

it.each([
  ["purchase_repair", 500, 500],
  ["purchase_repair", 20_000, 10_000],
  ["mail_import", 20_000, 2_000],
  ["photo_inventory", 20_000, 2_000],
] as const)(
  "caps %s scripts requesting %i output tokens at %i",
  async (purpose, requested, limit) => {
    const tool = readCodeExtension(fromPartial({}), purpose, () => "saved")
      .tools?.[0];
    if (!tool) throw new Error("Missing script tool");
    vm.mockResolvedValueOnce({ output: [] });
    await tool.execute(
      { code: `// @options: {"max_output_tokens":${requested}}\ntext(1)` },
      fromPartial({
        commit: vi.fn(),
        snapshot: vi.fn(),
      }),
      fromPartial({}),
    );
    expect(vm.mock.calls.at(-1)?.[0].code).toContain(
      `"max_output_tokens":${limit}}`,
    );
  },
);

it("recovers private call references and storage limits when Pi replays a journal without executing reads", async () => {
  const state = {
    deadline: 0,
    calls: {},
    resultSizes: {},
    returnedBytes: 0,
    stopped: "",
  };
  const doc = async (kind: unknown) => (kind === ScriptAdmission ? state : {});
  const executeTool = vi.fn(async () => ({
    taskId: "lamp-child",
    result: async () => ({ structuredOutput: { title: "Synthetic lamp" } }),
  }));
  const api = {
    taskId: "script-1",
    conversationId: "conversation-1",
    commit: async (fn: (tx: { doc: typeof doc }) => Promise<unknown>) =>
      fn({ doc }),
    snapshot: async () => state,
    executeTool,
  };
  const save = vi
    .fn<() => "saved" | "limit">()
    .mockReturnValueOnce("saved")
    .mockReturnValueOnce("limit");
  const name = "mcp__cubby__run_read";
  const journal = {
    details: { calls: [1, 2].map((id) => ({ id, name, status: "ok" })) },
  };
  vm.mockImplementationOnce(async (_raw, host, ctx) => {
    for (const id of [1, 2])
      await host.executeTool(name, { action: "repair_context" }, ctx, {
        key: "c" + id,
      });
    return journal;
  }).mockResolvedValueOnce(journal);
  async function attempt() {
    const tool = readCodeExtension(fromPartial({}), "purchase_repair", save)
      .tools?.[0];
    if (!tool) throw new Error("Missing script tool");
    return tool.execute({ code: "text(1)" }, fromPartial(api), fromPartial({}));
  }
  const startedAt = Date.now();
  const first = await attempt();
  expect(vm.mock.calls.at(-1)?.[0].code).toContain('"timeout_ms":20000');
  expect(state.deadline).toBeGreaterThanOrEqual(startedAt + 20_000);
  const originalDeadline = state.deadline;
  expect(first).toMatchObject({
    details: {
      calls: [
        { detailRef: expect.stringMatching(/^[a-f0-9]{64}$/u) },
        { detailMissing: "limit" },
      ],
    },
  });
  expect(JSON.stringify(first)).not.toContain("Synthetic lamp");
  expect(await attempt()).toEqual(first);
  expect(state.deadline).toBe(originalDeadline);
  expect(save).toHaveBeenCalledTimes(2);
  expect(executeTool).toHaveBeenCalledTimes(2);
});

it("overlaps independent durable reads, admits the next on failure and retains the real child key", async () => {
  const state = {
    deadline: 0,
    calls: {},
    resultSizes: {},
    returnedBytes: 0,
    stopped: "",
  };
  const doc = async (kind: unknown) => (kind === ScriptAdmission ? state : {});
  const gates = Array.from({ length: 8 }, () => Promise.withResolvers<void>());
  const started = gates.map(() => Promise.withResolvers<void>());
  const executeTool = vi.fn(
    async (
      _name: string,
      _args: unknown,
      _ctx: unknown,
      options: { key: string; wait: boolean },
    ) => {
      expect(options.wait).toBe(false);
      const index = Number(options.key.slice(1)) - 1;
      started[index]!.resolve();
      return {
        taskId: "child-" + options.key,
        result: async () => {
          await gates[index]!.promise;
          return { structuredOutput: { index } };
        },
      };
    },
  );
  const api = {
    taskId: "script-2",
    conversationId: "conversation-2",
    commit: async (fn: (tx: { doc: typeof doc }) => Promise<unknown>) =>
      fn({ doc }),
    snapshot: async () => state,
    executeTool,
  };
  const name = "mcp__cubby__run_read";
  vm.mockImplementationOnce(async (_raw, host, ctx) => {
    const read = (id: number, wait = true) =>
      host.executeTool(
        name,
        { action: "repair_context", input: { afterPurchase: "order-" + id } },
        ctx,
        { key: "c" + id, wait },
      );
    const first = await read(1, false);
    expect(first.taskId).toBe("child-c1");
    const results = Promise.allSettled([
      first.result(ctx),
      read(2),
      read(3),
      read(4),
    ]);
    await started[2]!.promise;
    expect(executeTool).toHaveBeenCalledTimes(3);
    gates[1]!.reject(new Error("read failed"));
    await started[3]!.promise;
    for (const gate of gates) gate.resolve();
    expect((await results).map((r) => r.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    await Promise.all([5, 6, 7, 8].map((id) => read(id)));
    expect(await read(9)).toMatchObject({
      isError: true,
      diagnostics: [{ code: "script_call_limit" }],
    });
    return {};
  });
  const tool = readCodeExtension(
    fromPartial({}),
    "purchase_repair",
    () => "saved",
  ).tools?.[0];
  if (!tool) throw new Error("Missing script tool");
  expect(
    await tool.execute({ code: "text(1)" }, fromPartial(api), fromPartial({})),
  ).toMatchObject({ isError: true });
  expect(executeTool).toHaveBeenCalledTimes(8);
  expect(Object.keys(state.resultSizes).sort()).toEqual([
    "c1",
    "c3",
    "c4",
    "c5",
    "c6",
    "c7",
    "c8",
  ]);
});
