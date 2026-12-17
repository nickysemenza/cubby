import {
  CUBBY_MCP_MUTATION_ACTIONS,
  CUBBY_MCP_SCRIPT_READS,
} from "@cubby/schemas/mcp-tools";
import { describe, expect, it } from "vite-plus/test";

import { scriptActionDisposition } from "~/domains/purchase-agent/server/service/tool-protocol";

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

  it("publishes only private context and catalog matches to a repair Run and its scripts", () => {
    const tools = purchaseAgentToolCatalog("purchase_repair");
    expect(tools.map(({ name }) => name)).toEqual(["run_read"]);
    expect(tools[0]?.description).toContain("- repair_context:");
    expect(tools[0]?.description).toContain("- repair_products:");
    for (const purpose of [
      "purchase_repair",
      "mail_import",
      "photo_inventory",
    ] as const) {
      expect(
        scriptActionDisposition(
          "mcp__cubby__run_read",
          "repair_products",
          purpose,
        ),
      ).toBe(purpose === "purchase_repair" ? "read" : "refused");
    }
    for (const catalog of [tools, compiled.tools]) {
      const description = catalog.find(
        (tool) => tool.name === "run_read",
      )?.description;
      expect(description).toContain(
        "linkedTransactions covers only accounts owned by this member",
      );
    }
    expect(tools[0]?.description).not.toContain("purchaseShortcode");
    expect(tools[0]?.description).not.toContain("- work_snapshot:");
    expect(
      scriptActionDisposition(
        "mcp__cubby__run_read",
        "repair_context",
        "purchase_repair",
      ),
    ).toBe("read");
    expect(
      scriptActionDisposition(
        "mcp__cubby__run_read",
        "repair_context",
        "mail_import",
      ),
    ).toBe("refused");
    expect(
      scriptActionDisposition(
        "mcp__cubby__run_read",
        "work_snapshot",
        "purchase_repair",
      ),
    ).toBe("refused");
    expect(
      scriptActionDisposition(
        "mcp__cubby__entity_read",
        "get",
        "purchase_repair",
      ),
    ).toBe("refused");
    expect(scriptActionDisposition("browser_read", "", "purchase_repair")).toBe(
      "refused",
    );
  });
});
