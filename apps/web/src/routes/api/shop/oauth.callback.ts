import { createFileRoute } from "@tanstack/react-router";

import { callbackHandlers } from "~/server/http/routes/api/shop/oauth";

export const Route = createFileRoute("/api/shop/oauth/callback")({
  server: { handlers: callbackHandlers },
});
