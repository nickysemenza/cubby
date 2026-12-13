import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute(
  "/api/capture/held-receipts/$observationId/release",
)({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.heldReceiptRelease.POST(ctx),
    },
  },
});
