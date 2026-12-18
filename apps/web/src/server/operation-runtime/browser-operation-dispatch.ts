import { handleOperationRequest } from "~/server/operation-runtime/operation-dispatch.server";

/**
 * The `/api/operations` entry for the Worker route and the SSR transport. Its
 * `#web/browser-operation-dispatch` alias resolves to a wire-only declaration
 * during typechecking so the client program never traces server implementations.
 */
export function handleBrowserOperationDispatch(
  request: Request,
): Promise<Response> {
  return handleOperationRequest(request);
}
