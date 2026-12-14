/**
 * Sentry 11 `dataCollection` policy for Cubby (a private, personal-use app).
 *
 * Collects full diagnostic context (user info, cookies, headers, query params,
 * DB query data, queues, GenAI/MCP inputs and outputs) and skips HTTP body
 * buffering (`httpBodies: []`) to stay safely within the 128 MiB Worker
 * memory budget.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: true,
  cookies: true,
  httpHeaders: {
    request: true,
    response: true,
  },
  httpBodies: [],
  urlQueryParams: true,
  genAI: { inputs: true, outputs: true },
  mcp: { inputs: true, outputs: true },
  databaseQueryData: true,
  queues: true,
  graphQL: { document: true, variables: true },
};
