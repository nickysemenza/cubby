import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/tasks/next")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.tasksNext.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.tasksNext.OPTIONS(ctx),
    },
  },
});
