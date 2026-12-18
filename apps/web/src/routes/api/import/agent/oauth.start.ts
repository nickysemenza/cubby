import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/import/agent/oauth/start", ["GET"]);

export const Route = createFileRoute("/api/import/agent/oauth/start")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
