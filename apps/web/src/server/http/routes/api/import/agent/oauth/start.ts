import {
  createPurchaseAgentOAuthState,
  ensurePurchaseAgentOAuthClient,
  purchaseAgentAuthorizeURL,
  purchaseAgentOAuthCookie,
  purchaseAgentConnectionRedirect,
} from "~/domains/run/server/repo/agent-auth";
import { APP_ORIGIN } from "~/lib/auth-constants";
import {
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";
import { getAuthSecret } from "~/server/lib/auth-configuration";
import { createPkcePair } from "~/server/lib/external-oauth-session";

export const handlers: ServerRouteHandlers<"/api/import/agent/oauth/start"> = {
  GET: async ({ request }) => {
    try {
      const context = requireActor(
        await createRequestContext({ headers: request.headers }),
      );
      await ensurePurchaseAgentOAuthClient(context.db);

      const state = crypto.randomUUID();
      const { verifier, challenge } = await createPkcePair();
      const stateToken = await createPurchaseAgentOAuthState({
        state,
        verifier,
        userId: context.auth.userId,
        secret: getAuthSecret(),
      });
      const authorizeUrl = purchaseAgentAuthorizeURL({ state, challenge });

      return new Response(null, {
        status: 302,
        headers: {
          Location: authorizeUrl.toString(),
          "Set-Cookie": purchaseAgentOAuthCookie(
            stateToken,
            APP_ORIGIN.startsWith("https:"),
          ),
        },
      });
    } catch {
      return Response.redirect(purchaseAgentConnectionRedirect("failed"), 302);
    }
  },
};
