import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/.well-known/openid-configuration", [
  "GET",
  "OPTIONS",
]);

export const Route = createFileRoute("/.well-known/openid-configuration")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
