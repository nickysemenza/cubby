import { describe, expect, it } from "vite-plus/test";

import { MCP_RESOURCE } from "~/lib/auth-constants";

import {
  clearPurchaseAgentOAuthCookie,
  createPurchaseAgentOAuthState,
  purchaseAgentAuthorizeURL,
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
