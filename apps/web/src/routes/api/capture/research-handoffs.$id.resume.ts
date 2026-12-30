import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/research-handoffs/$id/resume", [
  "POST",
  "OPTIONS",
]);

export const Route = createFileRoute(
  "/api/capture/research-handoffs/$id/resume",
)({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
