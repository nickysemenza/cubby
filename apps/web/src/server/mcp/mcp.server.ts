import {
  mcpToolCatalogOut,
  mcpUsageDashboardBrowserOut,
} from "@cubby/schemas/telemetry";

import { mcpContract } from "~/contracts/mcp.contract";
import {
  getMcpUsageAggregateData,
  listMcpUsageActivity,
} from "~/server/mcp/mcp-usage";
import { getMcpUsageDashboard } from "~/server/mcp/mcp-usage.service";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const mcpHandlers = implementOperationDomain(mcpContract, {
  listTools: async () => {
    const { listMcpToolCatalog, MCP_SERVER_INSTRUCTIONS } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP server loads only when its catalog is read.
      await import("~/server/mcp/server");
    const catalog = await listMcpToolCatalog();
    return mcpToolCatalogOut.parse({
      tools: catalog.tools,
      instructions: MCP_SERVER_INSTRUCTIONS,
    });
  },
  usageDashboard: async (context, input) => {
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP server loads only when its catalog is read.
    const { listMcpToolCatalog } = await import("~/server/mcp/server");
    return mcpUsageDashboardBrowserOut.parse(
      await getMcpUsageDashboard(context.db, input, {
        listCatalog: listMcpToolCatalog,
        loadAggregate: getMcpUsageAggregateData,
      }),
    );
  },
  usageActivity: (context, input) => listMcpUsageActivity(context.db, input),
});
