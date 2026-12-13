import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/missing-orders")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.missingOrders.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.missingOrders.OPTIONS(ctx),
    },
  },
});
