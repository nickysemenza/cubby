import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/heartbeat")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.heartbeat.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.heartbeat.OPTIONS(ctx),
    },
  },
});
