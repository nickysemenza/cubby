import { type UserId, userId } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { verifyJwsAccessToken } from "better-auth/oauth2";
import { errors as jose } from "jose";
import { z } from "zod";

import { decodeBase64UrlText } from "~/lib/base64";
import { AppError } from "~/server/errors/app-error";

const verifiedMcpClaimsSchema = z.object({
  sub: z.string().min(1).optional(),
  sid: z.string().optional(),
  azp: z.string().optional(),
  client_id: z.string().optional(),
  aud: z.union([z.string(), z.array(z.string())]).optional(),
});

const verifierErrorSchema = z.object({
  code: z.union([z.string(), z.number()]).optional(),
});

const unverifiedClaimsSchema = z.object({
  iss: z.json().optional(),
  aud: z.json().optional(),
  exp: z.json().optional(),
});

/**
 * The verifier failures that fault the presented token. A 401 makes an OAuth
 * client discard its login, so only these may produce one. Every other failure
 * (a key-set read that timed out, a database error) leaves the token unjudged.
 */
const TOKEN_FAULT_CODES: ReadonlySet<string | number> = new Set([
  jose.JWTExpired.code,
  jose.JWTClaimValidationFailed.code,
  jose.JWTInvalid.code,
  jose.JWSInvalid.code,
  jose.JWSSignatureVerificationFailed.code,
  jose.JWKSNoMatchingKey.code,
  // Every token we sign names its key, so an ambiguous one is not ours.
  jose.JWKSMultipleMatchingKeys.code,
  jose.JOSEAlgNotAllowed.code,
  jose.JOSENotSupported.code,
]);

type VerifyOptions = Parameters<typeof verifyJwsAccessToken>[1];
type VerifiedMcpClaims = z.infer<typeof verifiedMcpClaimsSchema>;
type UnverifiedClaims = z.infer<typeof unverifiedClaimsSchema>;

export type McpAuthRejectionDetail =
  | { aud: VerifiedMcpClaims["aud"] }
  | {
      reason: string;
      code: string | number | undefined;
      claims: UnverifiedClaims | null;
    };

export type VerifyMcpAccessToken = (
  token: string,
  options: VerifyOptions,
) => Promise<VerifiedMcpClaims>;

export interface McpActor {
  userId: UserId;
  /** `sid` claim — the better-auth session the grant hangs off, if present. */
  sessionId: string | null;
  /** Verified OAuth client identity, if the token names its client. */
  clientId: string | null;
  /** Present only for the private purchase-agent delegation credential. */
  purchaseAgentRunId?: string;
  /** OAuth refresh-grant row that authorized the private delegation. */
  purchaseAgentGrantId?: string;
  purchaseAgentModel?: string | undefined;
  purchaseAgentPassToken?: string | undefined;
  /** Signed coordinator generation of the delegated tool call, when stamped. */
  purchaseAgentGeneration?: string | undefined;
}

interface McpTokenVerifierDependencies {
  verifyAccessToken: VerifyMcpAccessToken;
  verificationOptions: VerifyOptions;
  reportRejection: (message: string, detail: McpAuthRejectionDetail) => void;
}

export function createMcpTokenVerifier({
  verifyAccessToken,
  verificationOptions,
  reportRejection,
}: McpTokenVerifierDependencies) {
  return async function verifyMcpToken(
    request: Request,
  ): Promise<McpActor | null> {
    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) return null;

    const token = authorization.slice("Bearer ".length).trim();
    if (!token) return null;

    // Claims only—never the bearer token itself. This diagnostic reaches
    // `wrangler tail`; verification below remains the authorization decision.
    const reject = (reason: string, code?: string | number) => {
      reportRejection("[MCP auth] token rejected", {
        reason,
        code,
        claims: decodeUnverifiedClaims(token),
      });
      return null;
    };

    let verified: VerifiedMcpClaims;
    try {
      verified = await verifyAccessToken(token, verificationOptions);
    } catch (error) {
      const code = verifierErrorSchema.safeParse(error).data?.code;
      // jose reports an undecodable token as a bare TypeError; better-auth
      // rewraps any TypeError from the key-set read, so this one is the token's.
      if (
        error instanceof TypeError ||
        (code !== undefined && TOKEN_FAULT_CODES.has(code))
      )
        return reject(getErrorMessage(error), code);
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        reason: "AUTH_VERIFICATION_UNAVAILABLE",
        message: "Cubby could not verify the access token",
        cause: error,
      });
    }

    const claims = verifiedMcpClaimsSchema.safeParse(verified);
    if (!claims.success) return reject(getErrorMessage(claims.error));
    const payload = claims.data;
    if (!payload.sub) {
      reportRejection("[MCP auth] token has no subject", { aud: payload.aud });
      return null;
    }
    return {
      userId: userId.parse(payload.sub),
      sessionId: payload.sid ?? null,
      clientId: payload.azp ?? payload.client_id ?? null,
    };
  };
}

function decodeUnverifiedClaims(token: string) {
  const segments = token.split(".");
  if (segments.length !== 3 || !segments[1]) return null;

  try {
    const decoded = JSON.parse(decodeBase64UrlText(segments[1]));
    const claims = unverifiedClaimsSchema.safeParse(decoded);
    return claims.success ? claims.data : null;
  } catch {
    return null;
  }
}

export function createUnauthorizedResponse(resource: string) {
  const url = new URL(resource);
  const resourceMetadataUrl = `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`;

  return function unauthorizedResponse() {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
      },
    });
  };
}
