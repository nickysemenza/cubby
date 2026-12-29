import { authServerMetadataHandler } from "~/server/http/oauth/issuer-metadata";
import { preflightHandler } from "~/server/http/oauth/metadata";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

// RFC 8414's path-insertion form for issuer `<origin>/api/auth`. The plugin
// serves the append form (`/api/auth/.well-known/...`) itself through the
// /api/auth/$ catch-all, but this variant sits outside it and needs a route.

export const handlers: ServerRouteHandlers<"/.well-known/oauth-authorization-server/api/auth"> =
  {
    GET: authServerMetadataHandler,
    OPTIONS: preflightHandler,
  };
