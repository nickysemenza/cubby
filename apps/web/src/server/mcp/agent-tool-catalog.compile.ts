import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";

import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";

import type { AgentCatalogTool } from "./agent-tool-catalog";
import { purchaseRepairReadBinding } from "./agent-tool-catalog.scope";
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
  purchase_repair: {},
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
 * The coordinator's catalog as data: the member's whole `tools/list` (names,
 * order, descriptions and input schemas), and the tools each Run purpose can
 * reach. The Worker build replaces this module with the compiled data.
 */
export function compileAgentToolCatalog(): {
  readonly tools: readonly AgentCatalogTool[];
  readonly purposes: Readonly<Record<AgentImportRunPurpose, readonly string[]>>;
  readonly privatePurchaseRepair: readonly AgentCatalogTool[];
} {
  const entries = (compiled: ReturnType<typeof compiledMcpTools>) =>
    compiled.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputJsonSchema,
    }));
  const tools = entries(
    compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS),
  );
  const repairBinding = purchaseRepairReadBinding(MCP_TOOL_BINDINGS.run_read!);
  const privatePurchaseRepair = entries(
    compiledMcpTools({ run_read: repairBinding }, MCP_TOOL_DECLARATIONS),
  );
  const reachableFor = (purpose: AgentImportRunPurpose) =>
    tools
      .filter((tool) => reachable(tool.name, purpose))
      .map((tool) => tool.name);
  const purposes = {
    mail_import: reachableFor("mail_import"),
    photo_inventory: reachableFor("photo_inventory"),
    purchase_repair: privatePurchaseRepair.map((tool) => tool.name),
  } satisfies Record<AgentImportRunPurpose, readonly string[]>;
  return { tools, purposes, privatePurchaseRepair };
}
