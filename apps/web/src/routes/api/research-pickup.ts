import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/research-pickup", ["POST"]);

export const Route = createFileRoute("/api/research-pickup")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
