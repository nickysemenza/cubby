import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";

import { compiledMcpTools } from "./tools/tool-registration";

/** pi-durable consumes the same generated input schemas as tools/list. */
export function purchaseAgentToolCatalog() {
  return compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS).map(
    (tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputJsonSchema,
    }),
  );
}
