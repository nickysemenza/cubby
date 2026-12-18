import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute(
  "/api/import/runs/$publicId/staged-image/$imageId",
  ["GET"],
);

export const Route = createFileRoute(
  "/api/import/runs/$publicId/staged-image/$imageId",
)({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
