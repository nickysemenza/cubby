import type { HttpRouteHandlers } from "~/lib/http/route-handler";
import type { LazyServerRouteMethods } from "~/lib/http/server-route-loader";
import type { FileRoutesById } from "~/routeTree.gen";

import type { ServerRouteStubTable } from "./route-stubs.gen";

/**
 * Exact server handler contract for a registered TanStack server route:
 * inferred path parameters from `routeTree.gen.ts` and exact HTTP methods
 * declared by the route stub.
 */
export type ServerRouteHandlers<Id extends keyof ServerRouteStubTable> =
  HttpRouteHandlers<
    FileRoutesById[Id]["types"]["allParams"],
    LazyServerRouteMethods<ServerRouteStubTable[Id]>
  >;
