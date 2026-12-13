import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/heartbeat")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.heartbeat.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.heartbeat.OPTIONS(ctx),
    },
  },
});
