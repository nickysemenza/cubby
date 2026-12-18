import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/config", ["GET", "OPTIONS"]);

export const Route = createFileRoute("/api/capture/config")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
