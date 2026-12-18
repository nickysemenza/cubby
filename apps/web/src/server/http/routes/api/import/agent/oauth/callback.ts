import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

import { handlePurchaseAgentOAuthCallback } from "../oauth.callback.impl";

export const handlers: ServerRouteHandlers<"/api/import/agent/oauth/callback"> =
  {
    GET: ({ request }) => handlePurchaseAgentOAuthCallback(request),
  };
