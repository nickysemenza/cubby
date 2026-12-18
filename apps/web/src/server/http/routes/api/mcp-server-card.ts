import type { HttpRouteHandlers } from "~/lib/http/route-handler";
import {
  discoveryPreflightResponse,
  handleMcpServerCardRequest,
} from "~/server/mcp/server-card";

export const handlers: HttpRouteHandlers<
  Record<never, never>,
  "GET" | "HEAD" | "OPTIONS"
> = {
  GET: ({ request }) => handleMcpServerCardRequest(request),
  HEAD: ({ request }) => handleMcpServerCardRequest(request),
  OPTIONS: () => discoveryPreflightResponse(),
};
