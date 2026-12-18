import {
  preflightHandler,
  protectedResourceHandler,
} from "~/server/http/oauth/metadata";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

// RFC 9728, resource-path form. This is the URL /api/mcp names in its 401
// `WWW-Authenticate: Bearer resource_metadata="..."` header, so it's the entry
// point for every client that discovers us the spec-compliant way.

export const handlers: ServerRouteHandlers<"/.well-known/oauth-protected-resource/api/mcp"> =
  {
    GET: protectedResourceHandler,
    OPTIONS: preflightHandler,
  };
