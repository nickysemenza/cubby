/**
 * TanStack Start tracing middleware
 * Traces all server-side requests including auth and explicit API routes
 */

import {
  createMiddleware,
  type RequestMiddlewareAfterServer,
} from "@tanstack/react-start";

import { readOperationTraceContext } from "~/lib/operation-observability";
import { withHttpRequestTrace } from "~/server/observability/http-request";

export const tracingMiddleware: RequestMiddlewareAfterServer<
  // oxlint-disable-next-line typescript/no-empty-object-type -- createMiddleware fixes TRegister to {}
  {},
  undefined,
  undefined
> = createMiddleware().server(async ({ handlerType, next, request }) => {
  return withHttpRequestTrace(
    request,
    handlerType,
    next,
    handlerType === "serverFn"
      ? readOperationTraceContext(request.headers)
      : undefined,
  );
});
