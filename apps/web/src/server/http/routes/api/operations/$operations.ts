import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

export const handlers: ServerRouteHandlers<"/api/operations/$operations"> = {
  ANY: async ({ request }) => {
    const { handleBrowserOperationDispatch } =
      await import("~/server/operation-runtime/browser-operation-dispatch");
    return handleBrowserOperationDispatch(request);
  },
};
