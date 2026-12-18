import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/.well-known/ai-catalog.json", [
  "GET",
  "HEAD",
  "OPTIONS",
]);

export const Route = createFileRoute("/.well-known/ai-catalog.json")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
