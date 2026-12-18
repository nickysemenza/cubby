import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

export const handlers: ServerRouteHandlers<"/api/native-workspace/session"> = {
  POST: async ({ request }) => {
    const { nativeWorkspaceSession } =
      await import("~/server/http/native-workspace-session");
    return nativeWorkspaceSession(request);
  },
};
