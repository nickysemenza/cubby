import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

export const handlers: ServerRouteHandlers<"/api/research-pickup"> = {
  POST: async ({ request }) => {
    const { handleResearchPickup } =
      await import("~/domains/run/server/operations/research-pickup-handler");
    return handleResearchPickup(request);
  },
};
