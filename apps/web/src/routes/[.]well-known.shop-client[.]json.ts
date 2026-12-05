import { createFileRoute } from "@tanstack/react-router";

import { handlers } from "~/server/http/routes/well-known.shop-client";

export const Route = createFileRoute("/.well-known/shop-client.json")({
  server: { handlers: handlers },
});
