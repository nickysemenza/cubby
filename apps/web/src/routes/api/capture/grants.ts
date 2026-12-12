import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/grants")({
  server: {
    handlers: {
      GET: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.grants.GET(ctx),
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.grants.POST(ctx),
    },
  },
});
