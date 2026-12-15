import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/runs/$shortcode")({
  server: {
    handlers: {
      GET: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runStatus.GET(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runStatus.OPTIONS(ctx),
    },
  },
});
