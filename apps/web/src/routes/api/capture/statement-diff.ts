import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/statement-diff", [
  "POST",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/capture/statement-diff")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
