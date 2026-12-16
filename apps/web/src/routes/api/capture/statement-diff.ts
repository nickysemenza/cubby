import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/statement-diff")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.statementDiff.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.statementDiff.OPTIONS(ctx),
    },
  },
});
