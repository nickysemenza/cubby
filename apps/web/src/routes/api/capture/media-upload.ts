import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/capture/media-upload", [
  "POST",
  "OPTIONS",
]);

export const Route = createFileRoute("/api/capture/media-upload")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
