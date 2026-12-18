import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/grant", [
  "GET",
  "DELETE",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/capture/grant")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
