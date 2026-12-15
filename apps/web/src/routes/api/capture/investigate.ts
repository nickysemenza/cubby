import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/investigate")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.investigate.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.investigate.OPTIONS(ctx),
    },
  },
});
