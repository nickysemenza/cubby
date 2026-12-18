import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/operations/$operations", ["ANY"]);

export const Route = createFileRoute("/api/operations/$operations")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
