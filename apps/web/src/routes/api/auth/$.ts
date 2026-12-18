import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/auth/$", ["GET", "POST"]);

export const Route = createFileRoute("/api/auth/$")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
