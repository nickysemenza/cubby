import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/search")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.search.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.search.OPTIONS(ctx),
    },
  },
});
