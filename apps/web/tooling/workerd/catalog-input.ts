/** Vite SSR entry for the build. Read the registered list directly because
 * the SDK client reorders schema keys when it validates a response. */
import { compileAgentToolCatalog } from "~/server/mcp/agent-tool-catalog.compile";
import { createMcpServer } from "~/server/mcp/server";
import { compileToolList } from "~/server/mcp/tools/tool-catalog";

export async function catalogInput() {
  const server = createMcpServer();
  try {
    return {
      listing: JSON.stringify(await compileToolList(server)),
      agent: JSON.stringify(compileAgentToolCatalog()),
    };
  } finally {
    await server.close();
  }
}
