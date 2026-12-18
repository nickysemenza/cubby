import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/mcp/server-card", [
  "GET",
  "HEAD",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/mcp/server-card")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
