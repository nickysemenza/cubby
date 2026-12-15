import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/commands/next")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.commandsNext.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.commandsNext.OPTIONS(ctx),
    },
  },
});
