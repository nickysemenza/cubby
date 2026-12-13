import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/settings")({
  server: {
    handlers: {
      GET: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.settings.GET(ctx),
      PUT: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.settings.PUT(ctx),
    },
  },
});
