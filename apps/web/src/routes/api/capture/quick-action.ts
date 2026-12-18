import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/quick-action", [
  "POST",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/capture/quick-action")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
