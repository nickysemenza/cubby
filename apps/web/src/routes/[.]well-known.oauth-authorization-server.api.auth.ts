import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute(
  "/.well-known/oauth-authorization-server/api/auth",
  ["GET", "OPTIONS"],
);

export const Route = createFileRoute(
  "/.well-known/oauth-authorization-server/api/auth",
)({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
