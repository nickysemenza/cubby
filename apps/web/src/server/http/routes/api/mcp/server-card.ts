import type { ServerRouteHandlers } from "~/server/http/routes/route-types";
import {
  discoveryPreflightResponse,
  handleMcpServerCardRequest,
} from "~/server/mcp/server-card";

export const handlers: ServerRouteHandlers<"/api/mcp/server-card"> = {
  GET: ({ request }) => handleMcpServerCardRequest(request),
  HEAD: ({ request }) => handleMcpServerCardRequest(request),
  OPTIONS: () => discoveryPreflightResponse(),
};
