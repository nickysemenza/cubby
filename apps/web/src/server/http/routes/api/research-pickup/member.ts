import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

async function handler({ request }: { request: Request }) {
  const { handleMemberResearchPickup } =
    await import("~/domains/run/server/operations/research-pickup-member");
  return handleMemberResearchPickup(request);
}

export const handlers: ServerRouteHandlers<"/api/research-pickup/member"> = {
  GET: handler,
  POST: handler,
};
