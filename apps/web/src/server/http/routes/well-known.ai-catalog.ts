import type { HttpRouteHandlers } from "~/lib/http/route-handler";
import {
  discoveryPreflightResponse,
  handleAiCatalogRequest,
} from "~/server/mcp/server-card";

export const handlers: HttpRouteHandlers<
  Record<never, never>,
  "GET" | "HEAD" | "OPTIONS"
> = {
  GET: ({ request }) => handleAiCatalogRequest(request),
  HEAD: ({ request }) => handleAiCatalogRequest(request),
  OPTIONS: () => discoveryPreflightResponse(),
};
