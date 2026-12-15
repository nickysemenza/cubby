import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/runs/$shortcode/decision")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runDecision.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runDecision.OPTIONS(ctx),
    },
  },
});
