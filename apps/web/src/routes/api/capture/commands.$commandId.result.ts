import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/commands/$commandId/result")(
  {
    server: {
      handlers: {
        POST: async (ctx) =>
          (
            await import("~/domains/retailer-capture/server/operations/capture-routes")
          ).captureHandlers.commandResult.POST(ctx),
        OPTIONS: async (ctx) =>
          (
            await import("~/domains/retailer-capture/server/operations/capture-routes")
          ).captureHandlers.commandResult.OPTIONS(ctx),
      },
    },
  },
);
