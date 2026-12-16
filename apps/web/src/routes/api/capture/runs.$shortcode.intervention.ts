import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute(
  "/api/capture/runs/$shortcode/intervention",
)({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.runIntervention.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.runIntervention.OPTIONS(ctx),
    },
  },
});
