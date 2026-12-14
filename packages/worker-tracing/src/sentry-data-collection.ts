/**
 * Sentry 11 `dataCollection` policy for Cubby (a private, personal-use app).
 *
 * Collects full diagnostic context (user info, query params, DB query data,
 * queues, GenAI/MCP inputs and outputs) while still denying authentication
 * credentials (cookies and auth/API-key headers) and skipping HTTP body
 * buffering (`httpBodies: []`) to stay safely within the 128 MiB Worker
 * memory budget.
 */
const AUTH_REQUEST_HEADERS = {
  deny: ["authorization", "cookie", "x-api-key", "x-cubby-background-key"],
};

const AUTH_RESPONSE_HEADERS = {
  deny: ["set-cookie"],
};

export const SENTRY_DATA_COLLECTION = {
  userInfo: true,
  cookies: false,
  httpHeaders: {
    request: AUTH_REQUEST_HEADERS,
    response: AUTH_RESPONSE_HEADERS,
  },
  httpBodies: [],
  urlQueryParams: true,
  genAI: { inputs: true, outputs: true },
  mcp: { inputs: true, outputs: true },
  databaseQueryData: true,
  queues: true,
  graphQL: { document: true, variables: true },
};
