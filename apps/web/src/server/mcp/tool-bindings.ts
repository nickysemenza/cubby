import type {
  McpActionOverride,
  McpToolDeclaration,
} from "~/contracts/mcp-define";
import { MCP_TOOLS } from "~/contracts/mcp-kernel-tools";
import { MCP_ACTION_OVERRIDES } from "~/contracts/mcp-tools";
import { MCP_TOOL_DATA } from "~/server/generated/mcp-tool-data.gen";
import * as contracts from "~/server/generated/operation-contracts.gen";
import { KERNEL_MCP_ACTIONS } from "~/server/mcp/kernel-actions";
import {
  bindMcpTool,
  type McpContract,
  type McpToolDatum,
} from "~/server/mcp/tool-binding";
import type { McpToolBindings } from "~/server/mcp/tools/tool-registration";

export { MCP_TOOL_DECLARATIONS } from "~/server/generated/mcp-tool-data.gen";

const kernelTools: Readonly<Record<string, McpToolDeclaration>> = MCP_TOOLS;
const overrides: Readonly<Record<string, McpActionOverride>> =
  MCP_ACTION_OVERRIDES;
const contractsByName: Readonly<Record<string, unknown>> = contracts;

/**
 * Every generated tool bound at once, for tests, the catalog snapshot
 * (`agent-tool-catalog.compile.ts`) and tools that inspect the whole
 * registry. It imports every contract and the entity kernel: the Worker's MCP
 * server loads each tool's binding on use instead (`MCP_TOOL_SOURCES`).
 */
const bindings: McpToolBindings = Object.fromEntries(
  Object.entries(MCP_TOOL_DATA).map(([name, tool]: [string, McpToolDatum]) => [
    name,
    bindMcpTool(name, tool, {
      // SAFETY: the generator names only catalog exports that are
      // operation contracts (`loadContracts`).
      contract: (exportName) => contractsByName[exportName] as McpContract,
      kernelTools,
      kernelActions: KERNEL_MCP_ACTIONS,
      overrides,
    }),
  ]),
);
// SAFETY: Object.fromEntries retains every generated tool key; bindMcpTool
// checks the runtime composition of each value.
export const MCP_TOOL_BINDINGS = bindings as {
  readonly [Tool in keyof typeof MCP_TOOL_DATA]: McpToolBindings[string];
};
