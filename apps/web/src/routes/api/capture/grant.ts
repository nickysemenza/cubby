import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/grant")({
  server: {
    handlers: {
      GET: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.grant.GET(ctx),
      DELETE: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.grant.DELETE(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.grant.OPTIONS(ctx),
    },
  },
});
