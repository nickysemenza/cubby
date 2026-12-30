import {
  createAuthenticator,
  delegationHolds,
} from "~/server/http/authenticate";
import { createRequestContext } from "~/server/http/request-context";
import { verifyMcpToken } from "~/server/mcp/auth";

const notAccepted = async (): Promise<never> => {
  throw new Error("The MCP endpoint accepts only an OAuth access token");
};

/**
 * Authentication for `/api/mcp`. `MCP_AUTH` accepts only a bearer token, which
 * verifies against the stored key set, so an MCP request never builds Better
 * Auth.
 */
export const authenticate = createAuthenticator({
  getSession: notAccepted,
  verifyApiKey: notAccepted,
  verifyMcpToken,
  context: createRequestContext,
  delegationHolds,
});
