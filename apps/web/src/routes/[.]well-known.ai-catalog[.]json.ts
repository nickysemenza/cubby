import { createFileRoute } from "@tanstack/react-router";

import { handlers } from "~/server/http/routes/well-known.ai-catalog";

export const Route = createFileRoute("/.well-known/ai-catalog.json")({
  server: { handlers },
});
