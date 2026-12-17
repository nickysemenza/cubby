import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { readCodeExtension } from "./read-code";
import { ScriptAdmission } from "./tool-protocol";

const vm = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-durable/codemode", () => ({
  CodemodeStoreDoc: {},
  createCodemodeExtension: () => ({ tools: [{ execute: vm }] }),
}));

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
    structuredOutput: { title: "Synthetic lamp" },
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
  const first = await attempt();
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
  expect(save).toHaveBeenCalledTimes(2);
  expect(executeTool).toHaveBeenCalledTimes(2);
});
