import { getAuth } from "~/server/http/auth";
import { withDefaultResource } from "~/server/http/oauth/default-resource";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

export const handlers: ServerRouteHandlers<"/api/auth/$"> = {
  GET: ({ request }) => getAuth().handler(request),
  POST: async ({ request }) =>
    getAuth().handler(await withDefaultResource(request)),
};
