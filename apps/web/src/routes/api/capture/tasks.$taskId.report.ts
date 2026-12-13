import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/capture/tasks/$taskId/report")({
  server: {
    handlers: {
      POST: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.taskReport.POST(ctx),
      OPTIONS: async (ctx) =>
        (
          await import("~/server/domains/retailer-capture/operations/capture-routes")
        ).captureHandlers.taskReport.OPTIONS(ctx),
    },
  },
});
