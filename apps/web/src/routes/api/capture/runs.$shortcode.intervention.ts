import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/runs/$shortcode/intervention", [
  "POST",
  "OPTIONS",
]);

export const Route = createFileRoute(
  "/api/capture/runs/$shortcode/intervention",
)({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
