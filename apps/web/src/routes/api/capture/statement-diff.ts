import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/statement-diff")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.statementDiff.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.statementDiff.OPTIONS(ctx),
    },
  },
});
