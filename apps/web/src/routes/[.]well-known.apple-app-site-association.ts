import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/.well-known/apple-app-site-association", [
  "GET",
]);

export const Route = createFileRoute("/.well-known/apple-app-site-association")(
  {
    server: { handlers },
  },
);

export type ServerRoute = typeof handlers;
