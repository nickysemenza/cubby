// Static on purpose: a lazy auth import inside a Worker request left the
// purchase agent's MCP tool calls unanswered (#2536).
import { getAuth } from "~/server/http/auth";
import {
  createAuthenticator,
  delegationHolds,
} from "~/server/http/authenticate";
import { createRequestContext } from "~/server/http/request-context";

/**
 * Authentication for endpoints that accept a Better Auth session or API key.
 * `/api/mcp` accepts neither and uses `~/server/mcp/authenticate`.
 */
export const authenticate = createAuthenticator({
  getSession: (options) => getAuth().api.getSession(options),
  verifyApiKey: (options) => getAuth().api.verifyApiKey(options),
  verifyMcpToken: async () => null,
  context: createRequestContext,
  delegationHolds,
});
