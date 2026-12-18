import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/ai/chatgpt", ["GET", "DELETE", "PATCH"]);

export const Route = createFileRoute("/api/ai/chatgpt")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
