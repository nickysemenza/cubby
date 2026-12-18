import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/runs/$shortcode/decision", [
  "POST",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/capture/runs/$shortcode/decision")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
