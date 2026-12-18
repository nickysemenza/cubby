/** The SSR import uses this signature without pulling server code into router types. */
export declare function handleBrowserOperationDispatch(
  request: Request,
): Promise<Response>;
