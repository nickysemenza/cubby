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
): AgentCatalogTool[] {
  const { tools, purposes, privatePurchaseRepair } = (snapshot ??=
    compileAgentToolCatalog());
  if (!purpose) return [...tools];
  if (purpose === "purchase_repair") return [...privatePurchaseRepair];
  const reachable = new Set(purposes[purpose]);
  return tools.filter((tool) => reachable.has(tool.name));
}
