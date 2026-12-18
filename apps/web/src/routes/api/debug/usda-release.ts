import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/debug/usda-release", ["GET", "POST"]);

export const Route = createFileRoute("/api/debug/usda-release")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
