import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/.well-known/oauth-authorization-server", [
  "GET",
  "OPTIONS",
]);

export const Route = createFileRoute("/.well-known/oauth-authorization-server")(
  {
    server: { handlers },
  },
);

export type ServerRoute = typeof handlers;
