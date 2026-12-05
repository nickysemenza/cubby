import { APP_ORIGIN } from "~/lib/auth-constants";
import type { HttpRouteHandlers } from "~/lib/http/route-handler";
import { getAppOrigin } from "~/server/cf-env";
import { shopClientMetadata } from "~/server/domains/shop/policy/oauth";

export const handlers: HttpRouteHandlers<Record<never, never>, "GET"> = {
  GET: () =>
    Response.json(
      shopClientMetadata(new URL(getAppOrigin() ?? APP_ORIGIN).origin),
      {
        headers: {
          "Cache-Control": "public, max-age=300",
          "Access-Control-Allow-Origin": "*",
        },
      },
    ),
};
