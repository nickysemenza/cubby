import { userId } from "@cubby/schemas/identifiers";
import { verifyJwsAccessToken } from "better-auth/oauth2";

import { MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";
import { db } from "~/server/db";
import { AppError } from "~/server/errors/app-error";
import { getAuth } from "~/server/http/auth";
import { hasConnectedAppGrant } from "~/server/http/oauth/oauth-consent";
import {
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
  isPurchaseAgentDelegationToken,
  verifyPurchaseAgentDelegation,
} from "~/server/lib/agent-delegation-token";
import { getAuthSecret } from "~/server/lib/auth-configuration";
import { createLogger } from "~/server/observability/log";

import {
  createMcpTokenVerifier,
  createUnauthorizedResponse,
  type VerifyMcpAccessToken,
} from "./auth-verifier";

const log = createLogger("mcp-auth");

/**
 * OAuth 2.1 bearer-token auth for the MCP endpoint.
 *
 * Access tokens are JWTs signed by our own authorization server (the
 * `oauthProvider` + `jwt` plugins in ~/lib/auth), so verification is local: pull
 * the JWKS once, check signature + `iss` + `aud` + `exp`. Then look up the
 * standing member-to-client grant so Disconnect takes effect on the next
 * request even if the access token has time left.
 */

/**
 * Read our own JWKS in-process instead of over the network.
 *
 * The obvious form — `jwksUrl: "<origin>/api/auth/jwks"` — fails in production
 * with `Jwks failed: <none>`: it makes the Worker issue a subrequest to its own
 * custom hostname, which Cloudflare does not route back to the same Worker.
 * Locally it works fine (a plain localhost fetch), so this only ever breaks
 * once deployed. Reading the key set directly is also simply better: no HTTP
 * round trip on the MCP hot path.
 */
const fetchJwks = () => getAuth().api.getJwks();

/**
 * Stable identity for better-auth's JWKS cache. Without it, a function-based
 * key source is re-read on every single verification.
 */
const JWKS_CACHE_KEY = {};

/**
 * The URL an unauthenticated client should fetch to learn how to authenticate.
 * Shape is fixed by RFC 9728 (origin + `/.well-known/oauth-protected-resource`
 * + the resource's path), and matches what the better-auth plugin's own
 * `handleMcpErrors` would emit for this audience.
 */
/**
 * Verify the `Authorization: Bearer <jwt>` on an MCP request.
 *
 * Returns null for anything unauthenticated — missing header, malformed token,
 * bad signature, wrong issuer/audience, expired. Callers respond with
 * {@link unauthorizedResponse}. Throws `AUTH_VERIFICATION_UNAVAILABLE` when the
 * token could not be judged, e.g. the key set could not be read.
 */
const verifyAccessToken: VerifyMcpAccessToken = async (token, options) =>
  verifyJwsAccessToken(token, options);

const verifyStandardMcpToken = createMcpTokenVerifier({
  verifyAccessToken,
  verificationOptions: {
    jwksFetch: fetchJwks,
    jwksCacheKey: JWKS_CACHE_KEY,
    verifyOptions: { issuer: OAUTH_ISSUER, audience: MCP_RESOURCE },
  },
  reportRejection: (message, detail) => log.error(message, { detail }),
});

/** Verify either a normal OAuth access token or a private, run-bound delegation. */
export const verifyMcpToken = async (request: Request) => {
  const authorization = request.headers.get("authorization");
  if (authorization?.startsWith("Bearer ")) {
    const token = authorization.slice("Bearer ".length).trim();
    if (token && isPurchaseAgentDelegationToken(token)) {
      const delegation = await verifyPurchaseAgentDelegation(
        token,
        getAuthSecret(),
      );
      if (delegation) {
        return {
          userId: userId.parse(delegation.sub),
          sessionId: null,
          clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
          purchaseAgentRunId: delegation.run_id,
          purchaseAgentGrantId: delegation.grant_id,
          purchaseAgentGeneration: delegation.generation,
          purchaseAgentPassToken: delegation.pass_token,
          purchaseAgentModel: delegation.model,
        };
      }
      return null;
    }
  }
  const member = await verifyStandardMcpToken(request);
  // The purchase agent acts only under a Run's delegation. Its plain sign-in
  // token would otherwise read as the member.
  if (!member?.clientId || member.clientId === PURCHASE_AGENT_OAUTH_CLIENT_ID)
    return null;
  try {
    return (await hasConnectedAppGrant(db, member.userId, member.clientId))
      ? member
      : null;
  } catch (cause) {
    // A storage failure leaves the grant unjudged. A 401 would discard the login.
    throw new AppError({
      code: "SERVICE_UNAVAILABLE",
      reason: "AUTH_VERIFICATION_UNAVAILABLE",
      message: "Cubby could not verify the connected app grant",
      cause,
    });
  }
};

/**
 * 401 that tells an MCP client where to start the OAuth flow. Without the
 * `WWW-Authenticate` header a client just reports a failed connection instead
 * of offering to sign in.
 */
export const unauthorizedResponse = createUnauthorizedResponse(MCP_RESOURCE);
