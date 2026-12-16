import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/clip")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.clip.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.clip.OPTIONS(ctx),
    },
  },
});
