import { userId } from "@cubby/schemas/identifiers";
import { verifyJwsAccessToken } from "better-auth/oauth2";
import { z } from "zod";

import { MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";
import { type Database, db } from "~/server/db";
import { jwks } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { getAuthSecret } from "~/server/lib/auth-configuration";
import {
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
  verifyPurchaseAgentDelegation,
} from "~/server/lib/purchase-agent-delegation";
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
 * `oauthProvider` + `jwt` plugins in ~/lib/auth), so verification is local:
 * read the key set, then check signature + `iss` + `aud` + `exp`.
 */

const ROTATED_KEY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

const publicJwk = z.looseObject({
  kty: z.string(),
  crv: z.string().optional(),
});

/** Keys stored before the `alg` column carry their algorithm as a curve. */
const ALG_BY_CURVE: ReadonlyMap<string, string> = new Map([
  ["Ed25519", "EdDSA"],
  ["P-256", "ES256"],
  ["P-521", "ES512"],
]);

/**
 * Read our own JWKS in-process instead of over the network.
 *
 * The obvious form — `jwksUrl: "<origin>/api/auth/jwks"` — fails in production
 * with `Jwks failed: <none>`: it makes the Worker issue a subrequest to its own
 * custom hostname, which Cloudflare does not route back to the same Worker.
 * Locally it works fine (a plain localhost fetch), so this only ever breaks
 * once deployed. Reading the key set directly is also simply better: no HTTP
 * round trip on the MCP hot path.
 *
 * It reads the table rather than `getAuth().api.getJwks()`, which would build
 * the whole authorization server to run this one query. The rows publish as
 * the `jwt` plugin's `/jwks` publishes them, including the 30 days a rotated
 * key keeps verifying; `auth.integration.test.ts` holds the two equal.
 */
export const fetchJwks = async (database: Database = db) => {
  const rows = await getDb(database)
    .select({
      id: jwks.id,
      publicKey: jwks.publicKey,
      alg: jwks.alg,
      expiresAt: jwks.expiresAt,
    })
    .from(jwks);
  const now = Date.now();
  return {
    keys: rows
      .filter(
        ({ expiresAt }) =>
          !expiresAt || expiresAt.getTime() + ROTATED_KEY_GRACE_MS > now,
      )
      .flatMap(({ id, publicKey, alg }) => {
        const key = publicJwk.safeParse(JSON.parse(publicKey)).data;
        if (!key) {
          // One unusable key must not stop tokens signed by the others.
          log.error("jwks_key_unusable", { id });
          return [];
        }
        return [
          {
            alg: alg ?? ALG_BY_CURVE.get(key.crv ?? "") ?? "EdDSA",
            ...key,
            kid: id,
          },
        ];
      }),
  };
};

/**
 * Stable identity for better-auth's JWKS cache. Without it, a function-based
 * key source is re-read on every single verification.
 */
const JWKS_CACHE_KEY = {};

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
    jwksFetch: () => fetchJwks(),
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
    const delegation = token
      ? await verifyPurchaseAgentDelegation(token, getAuthSecret())
      : null;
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
  }
  return await verifyStandardMcpToken(request);
};

/**
 * 401 that tells an MCP client where to start the OAuth flow. Without the
 * `WWW-Authenticate` header a client just reports a failed connection instead
 * of offering to sign in.
 */
export const unauthorizedResponse = createUnauthorizedResponse(MCP_RESOURCE);
