import { createFileRoute } from "@tanstack/react-router";

import { startHandlers } from "~/server/http/routes/api/shop/oauth";

export const Route = createFileRoute("/api/shop/oauth/start")({
  server: { handlers: startHandlers },
});
