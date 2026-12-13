import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/clip")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.clip.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.clip.OPTIONS(ctx),
    },
  },
});
