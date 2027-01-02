import { describe, expect, it } from "vite-plus/test";

import { MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";
import {
  PURCHASE_AGENT_DELEGATION_ISSUER,
  isPurchaseAgentDelegationToken,
  issuePurchaseAgentDelegation,
  verifyPurchaseAgentDelegation,
  type PurchaseAgentDelegationClaims,
} from "~/server/lib/agent-delegation-token";
import { createPkcePair } from "~/server/lib/external-oauth-session";

import {
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
  clearPurchaseAgentOAuthCookie,
  createPurchaseAgentOAuthState,
  purchaseAgentAuthorizeURL,
  purchaseAgentConnectionRedirect,
  purchaseAgentOAuthCookie,
  verifyPurchaseAgentOAuthState,
} from "./agent-auth";

const secret = "test-secret-with-more-than-enough-entropy";

describe("purchase agent auth tokens", () => {
  it("round trips an OAuth state without exposing it to JavaScript cookies", async () => {
    const token = await createPurchaseAgentOAuthState({
      state: "state-1",
      verifier: "v".repeat(48),
      userId: "user-1",
      secret,
    });

    await expect(verifyPurchaseAgentOAuthState(token, secret)).resolves.toEqual(
      {
        typ: "purchase-agent-oauth-state",
        state: "state-1",
        verifier: "v".repeat(48),
        userId: "user-1",
      },
    );
    await expect(
      verifyPurchaseAgentOAuthState(token, `${secret}-wrong`),
    ).resolves.toBeNull();

    const setCookie = purchaseAgentOAuthCookie(token, true);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Path=/api/import/agent/oauth/callback");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");
    const clearCookie = clearPurchaseAgentOAuthCookie(false);
    expect(clearCookie).toContain("HttpOnly");
    expect(clearCookie).toContain("Path=/api/import/agent/oauth/callback");
    expect(clearCookie).toContain("Max-Age=0");
    expect(clearCookie).not.toContain("Secure");
  });

  it("binds a short-lived delegation to one run and grant", async () => {
    const runId = "15119902-3ed6-4f04-a9cc-8c9860c399b2";
    const token = await issuePurchaseAgentDelegation({
      model: "synthetic-model",
      passToken: crypto.randomUUID(),
      runId,
      userId: "user-1",
      grantId: "grant-1",
      secret,
    });

    const verified: PurchaseAgentDelegationClaims | null =
      await verifyPurchaseAgentDelegation(token, secret);
    expect(verified).toMatchObject({
      sub: "user-1",
      run_id: runId,
      grant_id: "grant-1",
      azp: PURCHASE_AGENT_OAUTH_CLIENT_ID,
      iss: PURCHASE_AGENT_DELEGATION_ISSUER,
    });
    expect(verified!.exp - verified!.iat).toBe(5 * 60);
    expect(isPurchaseAgentDelegationToken(token)).toBe(true);
  });

  it("distinguishes purchase-agent delegation issuers from standard OAuth tokens", () => {
    const encodeSegment = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const header = encodeSegment({ alg: "RS256" });
    const standardOAuth = `${header}.${encodeSegment({ iss: OAUTH_ISSUER })}.sig`;
    const delegation = `${header}.${encodeSegment({ iss: PURCHASE_AGENT_DELEGATION_ISSUER })}.sig`;
    const otherIssuer = `${header}.${encodeSegment({ iss: "https://other.invalid" })}.sig`;

    expect(isPurchaseAgentDelegationToken(delegation)).toBe(true);
    expect(isPurchaseAgentDelegationToken(standardOAuth)).toBe(false);
    expect(isPurchaseAgentDelegationToken(otherIssuer)).toBe(false);
    expect(isPurchaseAgentDelegationToken("not-a-jwt")).toBe(false);
    expect(isPurchaseAgentDelegationToken("a.!!!.c")).toBe(false);
  });

  it("generates an S256-compatible verifier and challenge", async () => {
    const pair = await createPkcePair();
    expect(pair.verifier.length).toBeGreaterThanOrEqual(43);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(pair.verifier),
    );
    expect(pair.challenge).toBe(Buffer.from(digest).toString("base64url"));
  });

  it("redirects to settings with a closed status vocabulary", () => {
    const url = new URL(purchaseAgentConnectionRedirect("dispatch_failed"));
    expect(url.pathname).toBe("/settings/purchases");
    expect(url.searchParams.get("purchaseAgent")).toBe("dispatch_failed");
  });

  it("starts authorization with PKCE and the protected MCP resource", () => {
    const url = purchaseAgentAuthorizeURL({
      state: "state-1",
      challenge: "challenge-1",
    });
    expect(url.pathname).toBe("/api/auth/oauth2/authorize");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe(MCP_RESOURCE);
  });
});
