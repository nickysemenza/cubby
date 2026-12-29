import { authServerMetadataHandler } from "~/server/http/oauth/issuer-metadata";
import { preflightHandler } from "~/server/http/oauth/metadata";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

// RFC 8414 discovery. Clients that treat the origin as the issuer probe this
// bare path first (Claude Code's documented chain does), so serve the same
// metadata the issuer-suffixed alias returns.

export const handlers: ServerRouteHandlers<"/.well-known/oauth-authorization-server"> =
  {
    GET: authServerMetadataHandler,
    OPTIONS: preflightHandler,
  };
