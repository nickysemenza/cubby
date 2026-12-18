/**
 * Wire-only declaration for `#web/browser-operation-dispatch`.
 * `operation-call.ts` resolves this contract via `package.json#imports` so the
 * client TypeScript graph does not trace server implementations; the runtime
 * target (`browser-operation-dispatch.ts`) verifies its exports against it.
 */
export declare function handleBrowserOperationDispatch(
  request: Request,
): Promise<Response>;
