import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/runs/$shortcode/undo")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runUndo.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runUndo.OPTIONS(ctx),
    },
  },
});
