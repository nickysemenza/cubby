import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/runs/$shortcode/screenshot")(
  {
    server: {
      handlers: {
        POST: async (ctx) =>
          (
            await import("~/server/domains/retailer-capture/operations/capture-routes")
          ).captureHandlers.runScreenshot.POST(ctx),
        OPTIONS: async (ctx) =>
          (
            await import("~/server/domains/retailer-capture/operations/capture-routes")
          ).captureHandlers.runScreenshot.OPTIONS(ctx),
      },
    },
  },
);
