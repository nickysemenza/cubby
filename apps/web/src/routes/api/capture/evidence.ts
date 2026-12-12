import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/evidence")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.evidence.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.evidence.OPTIONS(ctx),
    },
  },
});
