import type { ServerRouteHandlers } from "~/server/http/routes/route-types";
async function handler({ request }: { request: Request }) {
  // Dynamic import: static MCP SDK imports crash the Vite HMR server.
  const { handleMcpHttpRequest } = await import("~/server/mcp/http-handler");
  return await handleMcpHttpRequest(request);
}

export const handlers: ServerRouteHandlers<"/api/mcp"> = {
  GET: handler,
  POST: handler,
};
