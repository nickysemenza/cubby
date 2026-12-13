import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/context")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.context.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.context.OPTIONS(ctx),
    },
  },
});
