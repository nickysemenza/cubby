import type { RequestMiddlewareAfterServer } from "@tanstack/react-start";

/** Keep the request tracing implementation out of Start's browser types. */
export declare const tracingMiddleware: RequestMiddlewareAfterServer<
  // oxlint-disable-next-line typescript/no-empty-object-type -- createMiddleware fixes TRegister to {}.
  {},
  undefined,
  undefined
>;
