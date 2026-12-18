import {
  preflightHandler,
  protectedResourceHandler,
} from "~/server/http/oauth/metadata";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

// RFC 9728. Claude Code checks this bare path before falling back to RFC 8414.

export const handlers: ServerRouteHandlers<"/.well-known/oauth-protected-resource"> =
  {
    GET: protectedResourceHandler,
    OPTIONS: preflightHandler,
  };
