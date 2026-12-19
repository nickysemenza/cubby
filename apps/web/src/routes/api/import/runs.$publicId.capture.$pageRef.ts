import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute(
  "/api/import/runs/$publicId/capture/$pageRef",
  ["GET"],
);

export const Route = createFileRoute(
  "/api/import/runs/$publicId/capture/$pageRef",
)({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
