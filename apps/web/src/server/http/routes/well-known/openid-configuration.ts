import { openIdConfigHandler } from "~/server/http/oauth/issuer-metadata";
import { preflightHandler } from "~/server/http/oauth/metadata";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

// OIDC discovery at the origin root. The canonical path-appended location
// (`/api/auth/.well-known/openid-configuration`) is served by the plugin
// through the /api/auth/$ catch-all; this covers clients that assume the root.

export const handlers: ServerRouteHandlers<"/.well-known/openid-configuration"> =
  {
    GET: openIdConfigHandler,
    OPTIONS: preflightHandler,
  };
