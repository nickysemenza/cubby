import type { ServerRouteHandlers } from "~/server/http/routes/route-types";
import {
  discoveryPreflightResponse,
  handleAiCatalogRequest,
} from "~/server/mcp/server-card";

export const handlers: ServerRouteHandlers<"/.well-known/ai-catalog.json"> = {
  GET: ({ request }) => handleAiCatalogRequest(request),
  HEAD: ({ request }) => handleAiCatalogRequest(request),
  OPTIONS: () => discoveryPreflightResponse(),
};
