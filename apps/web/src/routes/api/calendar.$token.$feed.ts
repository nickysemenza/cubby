import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/calendar/$token/$feed", ["GET", "HEAD"]);

export const Route = createFileRoute("/api/calendar/$token/$feed")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
