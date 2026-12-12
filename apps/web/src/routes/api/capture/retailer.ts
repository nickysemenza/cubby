import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/retailer")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.retailer.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.retailer.OPTIONS(ctx),
    },
  },
});
