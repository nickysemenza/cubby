import type { HttpRouteHandlers } from "~/lib/http/route-handler";

import { oauthHandler } from "./oauth.impl";

export const startHandlers: HttpRouteHandlers<
  Record<never, never>,
  "GET"
> = oauthHandler(true);
export const callbackHandlers: HttpRouteHandlers<
  Record<never, never>,
  "GET"
> = oauthHandler(false);
