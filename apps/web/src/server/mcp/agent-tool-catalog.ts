import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import type { JSONType } from "zod";

import { compileAgentToolCatalog } from "./agent-tool-catalog.compile";

/** One listed tool as the coordinator's model sees it. */
export type AgentCatalogTool = {
  name: string;
  description: string;
  inputSchema: { [key: string]: JSONType };
};

// In the Worker build this function reads static metadata. Tests and dev
// compile the same data from the current bindings.
let snapshot: ReturnType<typeof compileAgentToolCatalog> | undefined;

export function purchaseAgentToolCatalog(
  purpose?: AgentImportRunPurpose,
  investigation?: "investigate" | "repair",
): AgentCatalogTool[] {
  const catalog = (snapshot ??= compileAgentToolCatalog());
  if (!purpose) return [...catalog.tools];
  if (purpose === "purchase_repair")
    return [
      ...(investigation === "investigate"
        ? catalog.investigateOrder
        : investigation === "repair"
          ? catalog.repairOrder
          : catalog.privatePurchaseRepair),
    ];
  const { names, replacements } = catalog[purpose];
  const indexed = new Map(catalog.tools.map((tool) => [tool.name, tool]));
  for (const tool of replacements) indexed.set(tool.name, tool);
  return names.map((name) => indexed.get(name)!);
}
