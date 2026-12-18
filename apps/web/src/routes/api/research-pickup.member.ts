import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/research-pickup/member", [
  "GET",
  "POST",
]);

export const Route = createFileRoute("/api/research-pickup/member")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
