import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/debug/timing", ["GET"]);

export const Route = createFileRoute("/api/debug/timing")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
