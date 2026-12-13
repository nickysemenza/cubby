import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute(
  "/api/capture/handoffs/$coordinationId/resume",
)({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.handoffResume.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.handoffResume.OPTIONS(ctx),
    },
  },
});
