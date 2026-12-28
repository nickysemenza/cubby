export type HttpMethod =
  | "ANY"
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "HEAD";

type SegmentParam<Segment extends string> = Segment extends "$"
  ? { _splat?: string }
  : Segment extends `$${infer Name}`
    ? { [Key in Name]: string }
    : unknown;

type CollectRouteParams<Path extends string> =
  Path extends `${infer Segment}/${infer Rest}`
    ? SegmentParam<Segment> & CollectRouteParams<Rest>
    : SegmentParam<Path>;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/**
 * Path parameters derived directly from a TanStack server route ID so server
 * modules never pull `routeTree.gen.ts` into the server TypeScript program.
 * Browser-side `route-page-checks.gen.ts` asserts parity with `FileRoutesById`.
 */
export type ServerRouteParams<Id extends string> = Simplify<
  CollectRouteParams<Id>
>;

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
