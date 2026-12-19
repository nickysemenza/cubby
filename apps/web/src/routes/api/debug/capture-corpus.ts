import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/debug/capture-corpus", ["GET"]);

export const Route = createFileRoute("/api/debug/capture-corpus")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
