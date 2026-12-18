import { createFileRoute } from "@tanstack/react-router";

import { handlers } from "~/server/http/routes/api/mcp-server-card";

export const Route = createFileRoute("/api/mcp/server-card")({
  server: { handlers },
});
