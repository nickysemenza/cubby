import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";

import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";

import {
  compiledMcpTools,
  type McpToolBindings,
} from "./tools/tool-registration";

const bindings: McpToolBindings = MCP_TOOL_BINDINGS;

/**
 * The writer tools a delegated Run can reach, and why. Every other writer is
 * refused before it runs: member controls by `assertPiControl`
 * (`agent-capabilities.ts`), the rest by `assertPiWriteScope`
 * (`pi-write-scope.ts`), which admits only these actions for the purpose's
 * current claim. Publishing a refused writer only spends the coordinator's
 * isolate heap (its compiled action schemas) and the model's context.
 */
const RUN_WRITERS = {
  mail_import: {
    purchase_import:
      "prepare, commit and mail_resolve for the claimed Email; the self-governed mail_search and classify_mail",
    shipments: "record packages from the claimed Email",
    entity:
      "update notes on, and merge Products of, the claimed Email's records (directly or as commands items)",
    field_authority: "research on the claimed Email's records",
    finance: "allocate_settlement and converge proved by the claimed Email",
    run: "lifecycle cancel of its own Run",
  },
  photo_inventory: {
    run: "propose_groups for the offered page, commit_group, and lifecycle cancel of its own Run",
    entity:
      "update an offered photo's description or notes (directly or as commands items)",
    field_authority: "research on an offered photo",
  },
} as const satisfies Record<AgentImportRunPurpose, Record<string, string>>;

/**
 * Whether a delegated Run may call some action of this tool: a writer listed
 * for its purpose, or a read with at least one action that needs no external
 * access (the dispatcher refuses delegated `openWorld` reads). Reads stay for
 * both purposes: direct calls and Code Mode scripts (`scriptActionDisposition`)
 * use the whole read catalog.
 */
function reachable(name: string, purpose: AgentImportRunPurpose): boolean {
  const binding = bindings[name];
  if (!binding) return false;
  if (Object.hasOwn(RUN_WRITERS[purpose], name)) return true;
  return Object.values(binding.actions).some(
    (action) => action.kind === "query" && !action.spec.openWorld,
  );
}

/**
 * pi-durable consumes the same generated input schemas as tools/list. A
 * Run's purpose narrows them to the tools it can reach; unscoped, the catalog
 * is the member's whole `tools/list`.
 */
export function purchaseAgentToolCatalog(purpose?: AgentImportRunPurpose) {
  return compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS)
    .filter((tool) => !purpose || reachable(tool.name, purpose))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputJsonSchema,
    }));
}
