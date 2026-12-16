import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/media-upload")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.mediaUpload.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/domains/retailer-capture/server/operations/capture-routes")
        ).captureHandlers.mediaUpload.OPTIONS(ctx),
    },
  },
});
