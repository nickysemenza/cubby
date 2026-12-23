import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import type { PurchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import { signJWT, verifyJWT } from "better-auth/crypto";
import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { APP_ORIGIN, MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";
export type { PurchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import {
  oauthClient,
  oauthClientResource,
  oauthRefreshToken,
  oauthResource,
} from "~/server/db/auth.schema";
import { type Database } from "~/server/db/database";
import { outer, related } from "~/server/db/helpers/related";
import {
  repositoryQueries as getDb,
  repositoryTransaction as withTransaction,
} from "~/server/db/repository-access.boundary";
import { ledgerParty } from "~/server/db/schema";

export const PURCHASE_AGENT_OAUTH_CLIENT_ID = "cubby-purchase-agent";
const PURCHASE_AGENT_OAUTH_SOFTWARE_ID = "cubby-purchase-agent-v1";
export const PURCHASE_AGENT_OAUTH_COOKIE = "cubby_purchase_agent_oauth";
export const PURCHASE_AGENT_OAUTH_CALLBACK = `${APP_ORIGIN}/api/import/agent/oauth/callback`;

const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const DELEGATION_TTL_SECONDS = 5 * 60;

const oauthStateClaims = z.object({
  typ: z.literal("purchase-agent-oauth-state"),
  state: z.string().min(1),
  verifier: z.string().min(43),
  userId: z.string().min(1),
});

const delegationClaims = z.object({
  typ: z.literal("purchase-agent-delegation"),
  sub: z.string().min(1),
  azp: z.literal(PURCHASE_AGENT_OAUTH_CLIENT_ID),
  aud: z.literal(MCP_RESOURCE),
  iss: z.literal(`${OAUTH_ISSUER}/purchase-agent`),
  run_id: z.string().uuid(),
  grant_id: z.string().min(1),
  /** The coordinator generation of the tool call this bearer was minted for. */
  generation: z.string().min(1).optional(),
  pass_token: z.uuid(),
  model: z.string().min(1),
  iat: z.number(),
  exp: z.number(),
});

export type PurchaseAgentDelegationClaims = z.infer<typeof delegationClaims>;

export async function ensurePurchaseAgentOAuthClient(database: Database) {
  const now = new Date();
  await withTransaction(database, async (tx) => {
    await tx
      .insert(oauthResource)
      .values({
        id: "cubby-mcp",
        identifier: MCP_RESOURCE,
        name: "Cubby MCP",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: oauthResource.identifier });
    await tx
      .insert(oauthClient)
      .values({
        id: PURCHASE_AGENT_OAUTH_CLIENT_ID,
        clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
        clientSecret: null,
        disabled: false,
        skipConsent: false,
        enableEndSession: false,
        subjectType: "public",
        scopes: ["openid", "profile", "email", "offline_access"],
        userId: null,
        createdAt: now,
        updatedAt: now,
        name: "Cubby Purchase Agent",
        uri: APP_ORIGIN,
        softwareId: PURCHASE_AGENT_OAUTH_SOFTWARE_ID,
        softwareVersion: "1",
        redirectUris: [PURCHASE_AGENT_OAUTH_CALLBACK],
        tokenEndpointAuthMethod: "none",
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        requirePKCE: true,
        referenceId: PURCHASE_AGENT_OAUTH_SOFTWARE_ID,
      })
      .onConflictDoUpdate({
        target: oauthClient.clientId,
        set: {
          disabled: false,
          skipConsent: false,
          redirectUris: [PURCHASE_AGENT_OAUTH_CALLBACK],
          scopes: ["openid", "profile", "email", "offline_access"],
          tokenEndpointAuthMethod: "none",
          grantTypes: ["authorization_code", "refresh_token"],
          responseTypes: ["code"],
          requirePKCE: true,
          updatedAt: now,
        },
      });
    await tx
      .insert(oauthClientResource)
      .values({
        id: `${PURCHASE_AGENT_OAUTH_CLIENT_ID}:cubby-mcp`,
        clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
        resourceId: MCP_RESOURCE,
        createdAt: now,
      })
      .onConflictDoNothing({
        target: [oauthClientResource.clientId, oauthClientResource.resourceId],
      });
  });
}

export function purchaseAgentConnectionRedirect(
  status: PurchaseAgentConnectionStatus,
) {
  const url = new URL("/settings/purchases", APP_ORIGIN);
  url.searchParams.set("purchaseAgent", status);
  url.hash = "purchase-agent";
  return url.toString();
}

export function purchaseAgentAuthorizeURL(input: {
  state: string;
  challenge: string;
}) {
  const url = new URL("/api/auth/oauth2/authorize", APP_ORIGIN);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", PURCHASE_AGENT_OAUTH_CLIENT_ID);
  url.searchParams.set("redirect_uri", PURCHASE_AGENT_OAUTH_CALLBACK);
  url.searchParams.set("scope", "openid profile email offline_access");
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", MCP_RESOURCE);
  return url;
}

/**
 * A member's live agent permission. It lasts until they disconnect the agent,
 * so neither the token's own expiry nor the browser session it was granted in
 * counts here; the refresh token itself is never kept, and the token endpoint
 * still refuses it once expired. A login that is not a household member holds
 * no permission.
 */
export const activePurchaseAgentGrant = (memberUserId: string | SQL) =>
  and(
    eq(oauthRefreshToken.clientId, PURCHASE_AGENT_OAUTH_CLIENT_ID),
    eq(oauthRefreshToken.userId, memberUserId),
    isNull(oauthRefreshToken.revoked),
    related(
      ledgerParty,
      (party) =>
        sql`${party.userId} = ${outer(oauthRefreshToken.userId)} AND ${party.kind} = ${ledgerPartyKind.enum.member}`,
    ).exists(),
  );

export async function findActivePurchaseAgentGrant(
  database: Database,
  userId: string,
  grantId?: string,
  options?: { lock?: boolean },
) {
  const query = getDb(database)
    .select({ id: oauthRefreshToken.id })
    .from(oauthRefreshToken)
    .where(
      and(
        activePurchaseAgentGrant(userId),
        grantId ? eq(oauthRefreshToken.id, grantId) : undefined,
      ),
    )
    .orderBy(desc(oauthRefreshToken.createdAt))
    .limit(1);
  const [grant] = options?.lock ? await query.for("share") : await query;
  return grant ?? null;
}

export async function createPurchaseAgentOAuthState(input: {
  state: string;
  verifier: string;
  userId: string;
  secret: string;
}) {
  return await signJWT(
    {
      typ: "purchase-agent-oauth-state",
      state: input.state,
      verifier: input.verifier,
      userId: input.userId,
    },
    input.secret,
    OAUTH_STATE_TTL_SECONDS,
  );
}

export async function verifyPurchaseAgentOAuthState(
  token: string,
  secret: string,
) {
  const claims = await verifyJWT(token, secret);
  const parsed = oauthStateClaims.safeParse(claims);
  return parsed.success ? parsed.data : null;
}

export async function issuePurchaseAgentDelegation(input: {
  runId: string;
  userId: string;
  grantId: string;
  generation?: string | undefined;
  model: string;
  passToken: string;
  secret: string;
}) {
  return await signJWT(
    {
      typ: "purchase-agent-delegation",
      sub: input.userId,
      azp: PURCHASE_AGENT_OAUTH_CLIENT_ID,
      aud: MCP_RESOURCE,
      iss: `${OAUTH_ISSUER}/purchase-agent`,
      run_id: input.runId,
      grant_id: input.grantId,
      pass_token: input.passToken,
      model: input.model,
      ...(input.generation ? { generation: input.generation } : {}),
    },
    input.secret,
    DELEGATION_TTL_SECONDS,
  );
}

export async function verifyPurchaseAgentDelegation(
  token: string,
  secret: string,
): Promise<PurchaseAgentDelegationClaims | null> {
  const claims = await verifyJWT(token, secret);
  const parsed = delegationClaims.safeParse(claims);
  return parsed.success ? parsed.data : null;
}

export function purchaseAgentOAuthCookie(token: string, secure: boolean) {
  const attributes = [
    `${PURCHASE_AGENT_OAUTH_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/api/import/agent/oauth/callback",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${OAUTH_STATE_TTL_SECONDS}`,
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function clearPurchaseAgentOAuthCookie(secure: boolean) {
  const attributes = [
    `${PURCHASE_AGENT_OAUTH_COOKIE}=`,
    "Path=/api/import/agent/oauth/callback",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function readCookie(request: Request, name: string): string | null {
  for (const pair of request.headers.get("cookie")?.split(";") ?? []) {
    const [key, ...value] = pair.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return null;
}
