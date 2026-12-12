import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/grants/$grantId")({
  server: {
    handlers: {
      DELETE: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.grantById.DELETE(ctx),
    },
  },
});
