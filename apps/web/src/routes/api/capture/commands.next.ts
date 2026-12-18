import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/commands/next", [
  "POST",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/capture/commands/next")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
