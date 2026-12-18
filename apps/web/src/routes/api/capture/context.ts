import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/context", ["POST", "OPTIONS"]);

export const Route = createFileRoute("/api/capture/context")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
