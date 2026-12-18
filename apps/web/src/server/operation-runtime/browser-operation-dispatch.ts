import { handleOperationRequest } from "~/server/operation-runtime/operation-dispatch.server";

type DispatchContract = typeof import("#web/browser-operation-dispatch");
type DispatchModule = typeof import("./browser-operation-dispatch");
type VerifiedContractRequest = DispatchModule extends DispatchContract
  ? DispatchContract extends DispatchModule
    ? Request
    : never
  : never;

/**
 * The `/api/operations` entry for the Worker route and the SSR transport. Its
 * `#web/browser-operation-dispatch` alias resolves to a wire-only declaration
 * during typechecking so the client program never traces server implementations.
 */
export function handleBrowserOperationDispatch(
  request: Request,
): Promise<Response> {
  return handleOperationRequest(request satisfies VerifiedContractRequest);
}
