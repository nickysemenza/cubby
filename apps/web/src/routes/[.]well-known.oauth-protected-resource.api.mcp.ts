import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute(
  "/.well-known/oauth-protected-resource/api/mcp",
  ["GET", "OPTIONS"],
);

export const Route = createFileRoute(
  "/.well-known/oauth-protected-resource/api/mcp",
)({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
