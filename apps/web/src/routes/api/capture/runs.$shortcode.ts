import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/runs/$shortcode", [
  "GET",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/capture/runs/$shortcode")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
