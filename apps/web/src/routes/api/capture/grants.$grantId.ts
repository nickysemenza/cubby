import { createFileRoute } from "@tanstack/react-router";

import { captureHandlers } from "~/server/domains/retailer-capture/operations/capture-routes";

export const Route = createFileRoute("/api/capture/grants/$grantId")({
  server: { handlers: captureHandlers.grantById },
});
