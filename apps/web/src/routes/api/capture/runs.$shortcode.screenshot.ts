import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/runs/$shortcode/screenshot")(
  {
    server: {
      handlers: {
        POST: async (ctx) =>
          (
            await import("~/domains/retailer-capture/server/operations/capture-routes")
          ).captureHandlers.runScreenshot.POST(ctx),
        OPTIONS: async (ctx) =>
          (
            await import("~/domains/retailer-capture/server/operations/capture-routes")
          ).captureHandlers.runScreenshot.OPTIONS(ctx),
      },
    },
  },
);
