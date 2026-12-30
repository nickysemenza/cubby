import { verifyJwsAccessToken } from "better-auth/oauth2";
import { exportJWK, generateKeyPair, type JSONWebKeySet, SignJWT } from "jose";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
  issuePurchaseAgentDelegation,
} from "~/domains/run/server/repo/agent-delegation-token";
import { getAuthSecret } from "~/server/lib/auth-configuration";

import { verifyMcpToken as verifyRealMcpToken } from "./auth";
import {
  createMcpTokenVerifier,
  createUnauthorizedResponse,
  type McpAuthRejectionDetail,
  type VerifyMcpAccessToken,
} from "./auth-verifier";

const RESOURCE = "http://localhost:3000/api/mcp";
const ISSUER = "http://localhost:3000/api/auth";

const verifyAccessToken = vi.fn<VerifyMcpAccessToken>();
const verificationOptions = {
  jwksFetch: async () => ({ keys: [] }),
  jwksCacheKey: {},
  verifyOptions: { issuer: ISSUER, audience: RESOURCE },
} satisfies Parameters<VerifyMcpAccessToken>[1];
const reportRejection =
  vi.fn<(message: string, detail: McpAuthRejectionDetail) => void>();
const verifyMcpToken = createMcpTokenVerifier({
  verifyAccessToken,
  verificationOptions,
  reportRejection,
});
const unauthorizedResponse = createUnauthorizedResponse(RESOURCE);

function request(headers: Record<string, string> = {}) {
  return new Request("http://localhost:3000/api/mcp", {
    method: "POST",
    headers,
  });
}

describe("verifyMcpToken", () => {
  beforeEach(() => {
    verifyAccessToken.mockReset();
    reportRejection.mockReset();
  });

  it("verifies against this resource server's issuer and audience", async () => {
    verifyAccessToken.mockResolvedValue({
      sub: "user_1",
      sid: "sess_1",
      azp: "oauth-client-1",
    });

    const actor = await verifyMcpToken(
      request({ authorization: "Bearer token.abc.def" }),
    );

    expect(actor).toEqual({
      userId: "user_1",
      sessionId: "sess_1",
      clientId: "oauth-client-1",
    });
    expect(verifyAccessToken).toHaveBeenCalledWith(
      "token.abc.def",
      expect.objectContaining({
        verifyOptions: {
          issuer: ISSUER,
          audience: RESOURCE,
        },
      }),
    );
  });

  it("tolerates a token with no session claim", async () => {
    verifyAccessToken.mockResolvedValue({ sub: "user_1" });

    await expect(
      verifyMcpToken(request({ authorization: "Bearer t" })),
    ).resolves.toEqual({
      userId: "user_1",
      sessionId: null,
      clientId: null,
    });
  });

  it.each([
    ["no authorization header", {}],
    ["a non-bearer scheme", { authorization: "Basic abc" }],
    ["an empty bearer value", { authorization: "Bearer " }],
  ])("returns null for %s without calling the verifier", async (_, headers) => {
    await expect(verifyMcpToken(request(headers))).resolves.toBeNull();
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });

  it("returns null and reports allowlisted unverified claims when verification rejects", async () => {
    const error = Object.assign(new Error("JWTClaimValidationFailed"), {
      code: "ERR_JWT_EXPIRED",
    });
    verifyAccessToken.mockRejectedValue(error);

    await expect(
      verifyMcpToken(
        request({
          authorization:
            "Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJpc3N1ZXIiLCJhdWQiOiJhdWRpZW5jZSIsImV4cCI6MTIzfQ.signature",
        }),
      ),
    ).resolves.toBeNull();
    expect(reportRejection).toHaveBeenCalledWith("[MCP auth] token rejected", {
      reason: "JWTClaimValidationFailed",
      code: "ERR_JWT_EXPIRED",
      claims: { iss: "issuer", aud: "audience", exp: 123 },
    });
  });

  it("returns null when the token carries no subject", async () => {
    verifyAccessToken.mockResolvedValue({ sid: "sess_1" });

    await expect(
      verifyMcpToken(request({ authorization: "Bearer t" })),
    ).resolves.toBeNull();
  });
});

// A 401 makes an OAuth client discard its login. Production answered one for
// valid tokens while the key-set read was stalled, so the MCP portal dropped
// Cubby until someone signed in again. These run the real verifier: the split
// depends on the errors it actually throws.
describe("verifyMcpToken with the real verifier", () => {
  type Keys = Awaited<ReturnType<typeof generateKeyPair>>;
  let ours: Keys;
  let theirs: Keys;
  let jwks: JSONWebKeySet;

  beforeAll(async () => {
    ours = await generateKeyPair("RS256");
    theirs = await generateKeyPair("RS256");
    jwks = {
      keys: [{ ...(await exportJWK(ours.publicKey)), kid: "k1", alg: "RS256" }],
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const sign = (
    options: { key?: Keys; kid?: string; audience?: string; exp?: string } = {},
  ) =>
    new SignJWT({ sub: "user_1" })
      .setProtectedHeader({ alg: "RS256", kid: options.kid ?? "k1" })
      .setIssuer(ISSUER)
      .setAudience(options.audience ?? RESOURCE)
      .setExpirationTime(options.exp ?? "1h")
      .sign((options.key ?? ours).privateKey);

  const verify = (token: string, jwksFetch: () => Promise<JSONWebKeySet>) =>
    createMcpTokenVerifier({
      verifyAccessToken: verifyJwsAccessToken,
      verificationOptions: {
        jwksFetch,
        jwksCacheKey: {},
        verifyOptions: { issuer: ISSUER, audience: RESOURCE },
      },
      reportRejection,
    })(request({ authorization: `Bearer ${token}` }));

  it("accepts a token we signed", async () => {
    await expect(verify(await sign(), async () => jwks)).resolves.toMatchObject(
      { userId: "user_1" },
    );
  });

  it.each([
    ["undecodable", async () => "not-a-jwt"],
    ["expired", () => sign({ exp: "-1h" })],
    ["for another audience", () => sign({ audience: "https://other.test" })],
    ["signed by another key", () => sign({ key: theirs })],
    ["naming an unknown key", () => sign({ kid: "k2" })],
  ])("rejects a token that is %s", async (_, token) => {
    await expect(verify(await token(), async () => jwks)).resolves.toBeNull();
  });

  const unavailable = {
    code: "SERVICE_UNAVAILABLE",
    reason: "AUTH_VERIFICATION_UNAVAILABLE",
  };

  it.each([
    ["fails", new Error("Connection terminated unexpectedly")],
    ["throws a TypeError", new TypeError("fetch failed")],
  ])("does not judge a token when the key-set read %s", async (_, error) => {
    await expect(
      verify(await sign(), () => Promise.reject(error)),
    ).rejects.toMatchObject(unavailable);
  });

  it("does not judge a token when the key-set read stalls", async () => {
    const token = await sign();
    vi.useFakeTimers();
    const [result] = await Promise.all([
      Promise.allSettled([verify(token, () => new Promise(() => undefined))]),
      vi.advanceTimersByTimeAsync(5_000),
    ]);
    expect(result).toMatchObject([
      {
        status: "rejected",
        reason: { ...unavailable, cause: { code: "ERR_JWKS_TIMEOUT" } },
      },
    ]);
  });
});

describe("unauthorizedResponse", () => {
  // This header is the entry point to the whole OAuth flow: without it a client
  // reports a failed connection instead of offering to sign in.
  it("points clients at the RFC 9728 metadata for this resource", () => {
    const response = unauthorizedResponse();

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/api/mcp"',
    );
  });
});

describe("verifyMcpToken purchase-agent delegation routing", () => {
  it("verifies a signed purchase-agent delegation without calling JWKS", async () => {
    const runId = "15119902-3ed6-4f04-a9cc-8c9860c399b2";
    const passToken = crypto.randomUUID();
    const token = await issuePurchaseAgentDelegation({
      runId,
      userId: "user_1",
      grantId: "grant-1",
      generation: "gen-1",
      model: "synthetic-model",
      passToken,
      secret: getAuthSecret(),
    });

    await expect(
      verifyRealMcpToken(request({ authorization: `Bearer ${token}` })),
    ).resolves.toEqual({
      userId: "user_1",
      sessionId: null,
      clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
      purchaseAgentRunId: runId,
      purchaseAgentGrantId: "grant-1",
      purchaseAgentGeneration: "gen-1",
      purchaseAgentPassToken: passToken,
      purchaseAgentModel: "synthetic-model",
    });
  });

  it("rejects a delegation token signed with the wrong secret without falling through to JWKS", async () => {
    const token = await issuePurchaseAgentDelegation({
      runId: "15119902-3ed6-4f04-a9cc-8c9860c399b2",
      userId: "user_1",
      grantId: "grant-1",
      model: "synthetic-model",
      passToken: crypto.randomUUID(),
      secret: "wrong-secret-with-more-than-enough-entropy",
    });

    await expect(
      verifyRealMcpToken(request({ authorization: `Bearer ${token}` })),
    ).resolves.toBeNull();
  });
});
