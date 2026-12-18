import {
  createMiddleware,
  type RequestMiddlewareAfterServer,
} from "@tanstack/react-start";

import { getRequestId } from "~/server/observability/tracing";
import { withRequestId } from "~/server/worker/response-headers";

export function privateServerFunctionResponse(
  handlerType: string,
  response: Response,
  requestId?: string,
): Response {
  if (handlerType !== "serverFn") return response;
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("Vary", "Cookie, Authorization");
  return withRequestId(
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
    requestId,
  );
}

/** Authenticated server-function responses must never enter a shared cache. */
export const privateServerFunctionResponses: RequestMiddlewareAfterServer<
  // oxlint-disable-next-line typescript/no-empty-object-type -- createMiddleware fixes TRegister to {}
  {},
  undefined,
  undefined
> = createMiddleware().server(async ({ handlerType, next, request }) => {
  const result = await next();
  return privateServerFunctionResponse(
    handlerType,
    result.response,
    getRequestId(request.headers),
  );
});
