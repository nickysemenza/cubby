import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/media-upload")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.mediaUpload.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.mediaUpload.OPTIONS(ctx),
    },
  },
});
