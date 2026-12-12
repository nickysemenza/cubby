import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/history")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.history.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.history.OPTIONS(ctx),
    },
  },
});
