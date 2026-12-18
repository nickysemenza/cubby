import { createFileRoute } from "@tanstack/react-router";

import { lazyServerRoute } from "~/lib/http/server-route-loader";

const handlers = lazyServerRoute("/api/native-workspace/session", ["POST"]);

export const Route = createFileRoute("/api/native-workspace/session")({
  server: { handlers },
});

export type ServerRoute = typeof handlers;
