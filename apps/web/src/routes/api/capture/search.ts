import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/search", ["POST", "OPTIONS"]);

export const Route = createFileRoute("/api/capture/search")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
