import { getAuth } from "~/server/http/auth";
import { withDefaultResource } from "~/server/http/oauth/default-resource";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

export const handlers: ServerRouteHandlers<"/api/auth/$"> = {
  GET: ({ request }: { request: Request }) => {
    return getAuth().handler(request);
  },
  POST: async ({ request }: { request: Request }) => {
    return getAuth().handler(await withDefaultResource(request));
  },
};
