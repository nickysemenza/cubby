import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/import/runs/$publicId/agent/$", [
  "GET",
  "HEAD",
  "POST",
]);

export const Route = createFileRoute("/api/import/runs/$publicId/agent/$")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
