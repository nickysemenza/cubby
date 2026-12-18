import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/.well-known/oauth-protected-resource", [
  "GET",
  "OPTIONS",
]);

export const Route = createFileRoute("/.well-known/oauth-protected-resource")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
