import { createHash, randomBytes } from "node:crypto";

import type { UserId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withMcpRequestDatabase } from "tooling/test/mcp-request-database";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { APP_ORIGIN, MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { oauthClient, oauthConsent, user } from "~/server/db/auth.schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { getAuth } from "~/server/http/auth";
import { authenticate, MCP_AUTH } from "~/server/http/authenticate";
import { withDefaultResource } from "~/server/http/oauth/default-resource";
import {
  listConnectedApps,
  revokeConnectedApp,
} from "~/server/http/oauth/oauth-consent";
import { isDirectMember, memberSessionAgent } from "~/server/lib/member-actor";

import { handleMcpHttpRequest } from "./http-handler";

const ctx = withTestDb();
const redirectUri = "https://connector.example.test/callback";
const codeVerifier = randomBytes(32).toString("base64url");
const codeChallenge = createHash("sha256")
  .update(codeVerifier)
  .digest("base64url");

async function signIn(userId: UserId, email: string) {
  const auth = getAuth();
  const authContext = await auth.$context;
  const password = randomBytes(24).toString("base64url");
  await authContext.internalAdapter.linkAccount({
    accountId: userId,
    providerId: "credential",
    userId,
    password: await authContext.password.hash(password),
  });
  const response = await auth.api.signInEmail({
    body: { email, password },
    headers: new Headers({ origin: APP_ORIGIN }),
    asResponse: true,
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
}

async function postOAuth(
  endpoint: string,
  data: Record<string, unknown> | URLSearchParams,
  cookie?: string,
) {
  const form = data instanceof URLSearchParams;
  return getAuth().handler(
    await withDefaultResource(
      new Request(`${OAUTH_ISSUER}/oauth2/${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": form
            ? "application/x-www-form-urlencoded"
            : "application/json",
          origin: APP_ORIGIN,
          ...(cookie ? { cookie } : {}),
        },
        body: form ? data : JSON.stringify(data),
      }),
    ),
  );
}

async function registerConnector(name: string) {
  const response = await postOAuth("register", {
    client_name: name,
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
  });
  expect(response.status).toBe(201);
  return z.object({ client_id: z.string() }).parse(await response.json())
    .client_id;
}

async function connect(clientId: string, cookie: string, scope: string) {
  const query = new URLSearchParams({
    client_id: clientId,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    response_type: "code",
    scope,
    state: "synthetic-connection",
  });
  const authorize = await getAuth().handler(
    new Request(`${OAUTH_ISSUER}/oauth2/authorize?${query}`, {
      headers: { cookie },
    }),
  );
  expect(authorize.status).toBe(302);
  const consentUrl = new URL(
    z.string().parse(authorize.headers.get("location")),
    APP_ORIGIN,
  );
  expect(consentUrl.pathname).toBe("/oauth/consent");
  const consent = await postOAuth(
    "consent",
    { accept: true, oauth_query: consentUrl.searchParams.toString() },
    cookie,
  );
  expect(consent.status).toBe(200);
  const redirect = z.object({ url: z.url() }).parse(await consent.json()).url;
  const token = await postOAuth(
    "token",
    new URLSearchParams({
      client_id: clientId,
      code: z.string().parse(new URL(redirect).searchParams.get("code")),
      code_verifier: codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }),
  );
  expect(token.status).toBe(200);
  return z
    .object({ access_token: z.string(), refresh_token: z.string().optional() })
    .parse(await token.json());
}

const mcpRequest = (token: string) =>
  new Request(MCP_RESOURCE, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-method": "tools/list",
      "mcp-protocol-version": "2026-07-28",
      "x-forwarded-user-agent": "synthetic client label",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "synthetic-connector",
            version: "1",
          },
        },
      },
    }),
  });

it("checks the current grant for the signed-in member and client on each MCP request", async () => {
  const otherUser = testUserId("other-connector-member");
  const otherEmail = "other-connector-member@example.test";
  await getDb(ctx.db).insert(user).values({
    id: otherUser,
    name: "Synthetic other member",
    email: otherEmail,
  });
  for (const userId of [ctx.actor.userId, otherUser]) {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: `Synthetic ledger member ${userId}`,
      kind: "member",
      userId,
    });
  }

  const request = <T>(call: () => Promise<T>) =>
    withMcpRequestDatabase(ctx.db, call);
  const [clientId, cookie, otherCookie] = await request(async () => [
    await registerConnector("Synthetic shared connector"),
    await signIn(ctx.actor.userId, "test@example.com"),
    await signIn(otherUser, otherEmail),
  ]);
  const offline = await request(() =>
    connect(clientId, cookie, "profile offline_access"),
  );
  const accessOnly = await request(() =>
    connect(clientId, otherCookie, "profile"),
  );
  const [secondClientId, second] = await request(async () => {
    const id = await registerConnector("Synthetic independent connector");
    return [id, await connect(id, cookie, "profile")] as const;
  });
  expect(offline.refresh_token).toEqual(expect.any(String));
  expect(accessOnly.refresh_token).toBeUndefined();

  const send = (token: string) =>
    request(() => handleMcpHttpRequest(mcpRequest(token)));
  const expectCatalog = async (token: string) => {
    const response = await send(token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: "entity" }),
        ]),
      },
    });
  };
  await expectCatalog(offline.access_token);
  await withDatabaseOperationMetrics(async (metrics) => {
    const principal = await request(() =>
      authenticate(mcpRequest(offline.access_token), MCP_AUTH),
    );
    if (!("context" in principal))
      throw new Error("Expected a member principal");
    expect(principal.context.actorContext).toMatchObject({
      userId: ctx.actor.userId,
      oauthClientId: clientId,
      agentId: memberSessionAgent(clientId),
      clientName: "synthetic client label",
    });
    expect(isDirectMember(principal.context.actorContext)).toBe(true);
    expect(metrics.queryCount).toBe(2);
  });

  const grant = (await listConnectedApps(ctx.db, ctx.actor.userId)).find(
    (entry) => entry.clientId === clientId,
  );
  if (!grant) throw new Error("Expected the shared connector's standing grant");
  expect(grant.activeTokens).toBe(1);
  await getDb(ctx.db).insert(oauthConsent).values({
    id: "synthetic-duplicate-consent",
    clientId,
    userId: ctx.actor.userId,
    scopes: grant.scopes,
  });
  expect(await revokeConnectedApp(ctx.db, otherUser, grant.consentId)).toEqual({
    revoked: false,
  });
  await expectCatalog(offline.access_token);
  const revokes = await Promise.all(
    [grant.consentId, "synthetic-duplicate-consent"].map((consentId) =>
      revokeConnectedApp(ctx.db, ctx.actor.userId, consentId),
    ),
  );
  expect(revokes.filter(({ revoked }) => revoked)).toHaveLength(1);

  await withDatabaseOperationMetrics(async (metrics) => {
    const denied = await send(offline.access_token);
    expect(denied.status).toBe(401);
    expect(denied.headers.get("WWW-Authenticate")).toContain(
      "resource_metadata",
    );
    expect(metrics.queryCount).toBe(1);
  });
  await expectCatalog(accessOnly.access_token);
  await expectCatalog(second.access_token);
  expect(
    (await listConnectedApps(ctx.db, ctx.actor.userId)).map(
      (app) => app.clientId,
    ),
  ).toEqual([secondClientId]);

  // An enabled registration is also required when its consent is still present.
  await getDb(ctx.db)
    .update(oauthClient)
    .set({ disabled: true })
    .where(eq(oauthClient.clientId, clientId));
  expect((await send(accessOnly.access_token)).status).toBe(401);
});
