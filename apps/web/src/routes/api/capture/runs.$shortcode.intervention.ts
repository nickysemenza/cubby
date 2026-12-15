import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute(
  "/api/capture/runs/$shortcode/intervention",
)({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runIntervention.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.runIntervention.OPTIONS(ctx),
    },
  },
});
