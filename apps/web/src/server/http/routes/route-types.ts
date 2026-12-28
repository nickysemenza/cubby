import type {
  HttpRouteHandlers,
  ServerRouteParams,
} from "~/lib/http/route-handler";

import type { ServerRouteMethodTable } from "./route-stubs.gen";

/**
 * Exact server handler contract for a registered TanStack server route:
 * path parameters derived from the route ID and exact HTTP methods declared
 * by the route stub (verified against `routeTree.gen.ts` and the route stubs
 * in `route-page-checks.gen.ts`).
 */
export type ServerRouteHandlers<Id extends keyof ServerRouteMethodTable> =
  HttpRouteHandlers<ServerRouteParams<Id>, ServerRouteMethodTable[Id]>;
