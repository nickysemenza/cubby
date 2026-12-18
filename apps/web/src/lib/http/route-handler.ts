export type HttpMethod =
  | "ANY"
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "HEAD";

// Extraction must preserve required HTTP methods and route parameters without
// pulling router or server implementation dependencies into client declarations.
export type HttpRouteHandlers<Params, Methods extends HttpMethod> = {
  [Method in Methods]: (context: {
    request: Request;
    params: Params;
  }) => Response | Promise<Response>;
};

/**
 * Deterministic 1-to-1 mapping from a TanStack server route ID to its server
 * handler module path relative to `apps/web/src/server/http/routes/`.
 * Leading `/.well-known/` becomes `well-known/` so no directory starts with `.`.
 */
export function serverRouteRelativePath(routeId: string): string {
  return routeId
    .replace(/\/$/u, "/index")
    .replace(/^\/\./u, "/")
    .replace(/^\//u, "");
}
