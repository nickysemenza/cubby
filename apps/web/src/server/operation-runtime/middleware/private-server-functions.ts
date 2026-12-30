import {
  createMiddleware,
  type RequestMiddlewareAfterServer,
} from "@tanstack/react-start";

import { getRequestId } from "~/server/observability/tracing";

export function privateServerFunctionResponse(
  handlerType: string,
  response: Response,
  requestId?: string,
): Response {
  if (handlerType !== "serverFn") return response;
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("Vary", "Cookie, Authorization");
  if (requestId) headers.set("x-request-id", requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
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
