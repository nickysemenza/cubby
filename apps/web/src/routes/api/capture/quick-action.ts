import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/quick-action")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.quickAction.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.quickAction.OPTIONS(ctx),
    },
  },
});
