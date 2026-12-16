import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/research-pickup")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleResearchPickup } =
          await import("~/server/domains/run/operations/research-pickup-handler");
        return handleResearchPickup(request);
      },
    },
  },
});
