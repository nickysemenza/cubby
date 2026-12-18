import { type HttpMethod, serverRouteRelativePath } from "./route-handler";

type LazyServerRouteContext = {
  readonly request: Request;
};

type LoadedServerRouteModule = {
  readonly handlers: Partial<
    Record<
      HttpMethod,
      (context: LazyServerRouteContext) => Response | Promise<Response>
    >
  >;
};

const SERVER_ROUTE_PREFIX = "../../server/http/routes/";
const SERVER_ROUTE_SUFFIX = ".ts";
export const SERVER_ROUTE_ID = Symbol("serverRouteId");

// Native Vite lazy glob: Vite/Rolldown emits one lazy server chunk per route
// handler module, while TypeScript does not traverse the glob into the server
// implementation graph from `routeTree.gen.ts`. All server-only routes are
// pruned from the client route tree by TanStack Start.
const serverRouteModules = import.meta.env.SSR
  ? import.meta.glob<LoadedServerRouteModule>([
      "../../server/http/routes/**/*.ts",
      "!../../server/http/routes/**/*.test.ts",
      "!../../server/http/routes/**/*.impl.ts",
      "!../../server/http/routes/**/*.gen.ts",
      "!../../server/http/routes/route-types.ts",
    ])
  : undefined;

// Omit `params` from the stub callback type so TanStack Router keeps
// `ResolveParams<TPath>` on `Route["types"]["allParams"]` instead of widening
// it to `unknown`; the full runtime context `{ request, params, ... }` is
// forwarded unchanged to the server handler.
type LazyServerRouteHandler = (
  context: LazyServerRouteContext,
) => Promise<Response>;

type LazyServerRouteHandlers<
  RouteId extends string,
  Methods extends HttpMethod,
> = {
  readonly [Method in Methods]: LazyServerRouteHandler;
} & {
  readonly [SERVER_ROUTE_ID]: RouteId;
};

export type LazyServerRouteStub<RouteId extends string = string> = {
  readonly [SERVER_ROUTE_ID]: RouteId;
};

export type LazyServerRouteId<Stub> =
  Stub extends LazyServerRouteStub<infer RouteId> ? RouteId : never;

export type LazyServerRouteMethods<Stub> = Extract<keyof Stub, HttpMethod>;

/**
 * Bind a TanStack server-only `createFileRoute` entry to its lazily-loaded
 * handler module under `src/server/http/routes/`.
 */
export function lazyServerRoute<
  const RouteId extends string,
  const Methods extends readonly [HttpMethod, ...HttpMethod[]],
>(
  routeId: RouteId,
  methods: Methods,
): LazyServerRouteHandlers<RouteId, Methods[number]> {
  const key = `${SERVER_ROUTE_PREFIX}${serverRouteRelativePath(routeId)}${SERVER_ROUTE_SUFFIX}`;
  const load = serverRouteModules?.[key];
  if (!load) {
    throw new Error(
      `Missing server HTTP route handler module for ${routeId} (${key})`,
    );
  }

  const handlers: Partial<Record<HttpMethod, LazyServerRouteHandler>> & {
    [SERVER_ROUTE_ID]: RouteId;
  } = { [SERVER_ROUTE_ID]: routeId };

  for (const method of methods) {
    handlers[method] = async (context) => {
      const module = await load();
      const handler = module.handlers[method];
      if (!handler) {
        throw new Error(
          `Server HTTP route ${routeId} (${key}) does not export handler for ${method}`,
        );
      }
      return handler(context);
    };
  }

  return handlers as LazyServerRouteHandlers<RouteId, Methods[number]>;
}
