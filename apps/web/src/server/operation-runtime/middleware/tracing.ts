/**
 * TanStack Start tracing middleware
 * Traces all server-side requests including auth and explicit API routes
 */

import {
  createMiddleware,
  type RequestMiddlewareAfterServer,
} from "@tanstack/react-start";

import { httpRouteTemplate } from "~/lib/http-route-template";
import {
  readOperationTraceContext,
  serverFunctionTraceName,
  operationTraceAttributes,
} from "~/lib/operation-observability";
import { TraceNames, withTrace } from "~/server/observability/tracing";

export const tracingMiddleware: RequestMiddlewareAfterServer<
  // oxlint-disable-next-line typescript/no-empty-object-type -- createMiddleware fixes TRegister to {}
  {},
  undefined,
  undefined
> = createMiddleware().server(async ({ handlerType, next, request }) => {
  const url = new URL(request.url);
  const startContext =
    handlerType === "serverFn"
      ? readOperationTraceContext(request.headers)
      : undefined;
  const routeTemplate = httpRouteTemplate(url.pathname, {
    serverFunction: handlerType === "serverFn",
  });
  const traceName = startContext
    ? serverFunctionTraceName(startContext)
    : handlerType === "serverFn"
      ? "start.serverFn"
      : TraceNames.route(request.method, routeTemplate);

  return withTrace(traceName, async (span) => {
    // Do not export a server-function id or GET payload. The validated
    // Start context carries the useful semantic grouping instead.
    span.setAttributes({
      "http.request.method": request.method,
      "http.route": routeTemplate,
      ...operationTraceAttributes(startContext),
    });

    const result = await next();
    span.setAttribute("http.response.status_code", result.response.status);
    return result;
  });
});
