import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/handoffs")({
  server: {
    handlers: {
      GET: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.handoffs.GET(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.handoffs.OPTIONS(ctx),
    },
  },
});
