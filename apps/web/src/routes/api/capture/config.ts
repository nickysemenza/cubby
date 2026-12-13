import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/config")({
  server: {
    handlers: {
      GET: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.config.GET(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.config.OPTIONS(ctx),
    },
  },
});
