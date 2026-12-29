import { getAuth } from "~/server/http/auth";

import { withCors } from "./metadata";

/**
 * Replay root-level issuer discovery aliases under the Better Auth handler.
 * Its per-request origin inference populates ctx.baseURL and makes the endpoint
 * URLs absolute for RFC 8414 in both development and production.
 */
function proxyToAuthHandler(canonicalPath: string) {
  return async ({ request }: { request: Request }) => {
    const url = new URL(request.url);
    url.pathname = canonicalPath;
    return withCors(
      await getAuth().handler(
        new Request(url, { method: request.method, headers: request.headers }),
      ),
    );
  };
}

/** RFC 8414 authorization server metadata. */
export const authServerMetadataHandler = proxyToAuthHandler(
  "/api/auth/.well-known/oauth-authorization-server",
);

/** OpenID Connect discovery metadata. */
export const openIdConfigHandler = proxyToAuthHandler(
  "/api/auth/.well-known/openid-configuration",
);
