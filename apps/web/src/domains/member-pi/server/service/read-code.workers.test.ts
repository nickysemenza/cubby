import { describe, expect, it } from "vite-plus/test";

import { createMemberReadSandbox } from "~/server/mcp/dynamic-worker-sandbox";

import { runMemberPiReadCode } from "./read-code";

describe("Member Pi in a Dynamic Worker", () => {
  it("projects leased fields and has no ambient network or writers", async () => {
    const result = await runMemberPiReadCode(
      {
        code: `
        if (typeof fetch !== "undefined" || "mcp__cubby__entity" in tools) throw new Error("Unexpected authority");
        const item = await tools.mcp__cubby__entity_read({action: "get", input: {entity: "task", id: "TSK-2ABC", fields: ["name"]}});
        const trace = await tools.mcp__cubby__entity_graph_read({action: "trace", input: {id: "TSK-2ABC", referencesOnly: true}});
        text(item.name + " " + trace.root.shortcode);
      `,
      },
      {
        sandbox: async (options) => createMemberReadSandbox(options),
        takeCall: () => true,
        isLeased: async (id) => id === "TSK-2ABC",
        call: async (name) =>
          name === "entity_graph_read"
            ? { ok: true, value: { root: { shortcode: "TSK-2ABC" } } }
            : {
                ok: true,
                value: { item: { name: "Synthetic task", notes: "Private" } },
              },
      },
    );
    expect(result).toEqual({
      ok: true,
      value: { output: "Synthetic task TSK-2ABC" },
    });
  });
});
