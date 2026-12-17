import {
  CUBBY_MCP_MUTATION_ACTIONS,
  CUBBY_MCP_SCRIPT_READS,
} from "@cubby/schemas/mcp-tools";
import { describe, expect, it } from "vite-plus/test";

import { purchaseAgentToolCatalog } from "./agent-tool-catalog";
import { compileAgentToolCatalog } from "./agent-tool-catalog.compile";
import { MCP_TOOL_BINDINGS } from "./tool-bindings";

describe("agent tool catalog", () => {
  const compiled = compileAgentToolCatalog();

  it("admits exactly the local query actions to Code Mode", () => {
    const reads = Object.entries(MCP_TOOL_BINDINGS).flatMap(([name, binding]) =>
      Object.entries(binding.actions).flatMap(([action, entry]) =>
        entry.kind === "query" && !entry.spec.openWorld
          ? [name + "." + action]
          : [],
      ),
    );
    const writes = new Set<string>(CUBBY_MCP_MUTATION_ACTIONS);
    expect(reads.filter((name) => writes.has(name))).toEqual([]);
    expect([...CUBBY_MCP_SCRIPT_READS].sort()).toEqual(reads.sort());
  });

  it.each([undefined, "mail_import", "photo_inventory"] as const)(
    "serves the compiled %s catalog with the same names, order, descriptions and schemas",
    (purpose) => {
      const reachable = purpose && new Set(compiled.purposes[purpose]);
      expect(purchaseAgentToolCatalog(purpose)).toEqual(
        compiled.tools.filter((tool) => !reachable || reachable.has(tool.name)),
      );
    },
  );
});
