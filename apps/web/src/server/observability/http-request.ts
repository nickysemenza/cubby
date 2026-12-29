import { httpRouteTemplate } from "~/lib/http-route-template";
import {
  type OperationTraceContext,
  operationTraceAttributes,
  serverFunctionTraceName,
} from "~/lib/operation-observability-format";
import { TraceNames, withTrace } from "~/server/observability/tracing";

export function withHttpRequestTrace<T extends { response: Response }>(
  request: Request,
  handlerType: "router" | "serverFn",
  next: () => T | Promise<T>,
  startContext?: OperationTraceContext,
): Promise<T> {
  const routeTemplate = httpRouteTemplate(new URL(request.url).pathname, {
    serverFunction: handlerType === "serverFn",
  });
  const traceName = startContext
    ? serverFunctionTraceName(startContext)
    : handlerType === "serverFn"
      ? "start.serverFn"
      : TraceNames.route(request.method, routeTemplate);

  return withTrace(traceName, async (span) => {
    // The validated context groups server functions without exporting IDs or payloads.
    span.setAttributes({
      "http.request.method": request.method,
      "http.route": routeTemplate,
      ...operationTraceAttributes(startContext),
    });

    const result = await next();
    span.setAttribute("http.response.status_code", result.response.status);
    return result;
  });
}
