import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { verifyJwsAccessToken } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";
import * as authSchema from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";

import { fetchJwks } from "./auth";
import { createMcpTokenVerifier } from "./auth-verifier";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("the MCP key set", () => {
  const ctx = withTestDb();

  it("is the key set the authorization server publishes", async () => {
    const row = async (
      id: string,
      algorithm: "EdDSA" | "ES256" | "RS256",
      values: Partial<typeof authSchema.jwks.$inferInsert> = {},
    ) => {
      const { publicKey } = await generateKeyPair(algorithm, {
        extractable: true,
      });
      return {
        id,
        publicKey: JSON.stringify(await exportJWK(publicKey)),
        privateKey: "synthetic",
        createdAt: new Date(),
        ...values,
      };
    };
    await getDb(ctx.db)
      .insert(authSchema.jwks)
      .values([
        await row("current", "EdDSA", { alg: "EdDSA", crv: "Ed25519" }),
        await row("before-alg-column", "EdDSA"),
        await row("curve-only", "ES256"),
        await row("rsa-before-alg-column", "RS256"),
        await row("rsa", "RS256", { alg: "RS256" }),
        await row("rotated", "EdDSA", {
          expiresAt: new Date(Date.now() - 29 * DAY_MS),
        }),
        await row("retired", "EdDSA", {
          expiresAt: new Date(Date.now() - 31 * DAY_MS),
        }),
      ]);
    const auth = betterAuth({
      secret: "synthetic-secret-of-sufficient-length",
      baseURL: "https://cubby.invalid",
      database: drizzleAdapter(getDb(ctx.db), {
        provider: "pg",
        schema: authSchema,
      }),
      plugins: [jwt()],
    });

    const published = await auth.api.getJwks();
    const byId = (keys: { kid?: string }[]) =>
      keys.toSorted((a, b) => (a.kid ?? "").localeCompare(b.kid ?? ""));

    const read = await fetchJwks(ctx.db);
    expect(read.keys.map(({ kid }) => kid)).not.toContain("retired");
    expect(byId(read.keys)).toEqual(byId(published.keys));
  });

  it("keeps the other keys when one stored key is unusable", async () => {
    const { publicKey } = await generateKeyPair("EdDSA", { extractable: true });
    const row = (id: string, key: object) => ({
      id,
      publicKey: JSON.stringify(key),
      privateKey: "synthetic",
      createdAt: new Date(),
    });
    await getDb(ctx.db)
      .insert(authSchema.jwks)
      .values([row("usable", await exportJWK(publicKey)), row("broken", {})]);
    const { keys } = await fetchJwks(ctx.db);
    expect(keys.map(({ kid }) => kid)).toEqual(["usable"]);
  });

  // Better Auth's endpoint creates a key here; reading a token must not write.
  it("refuses every token while no key is stored", async () => {
    expect(await fetchJwks(ctx.db)).toEqual({ keys: [] });
    const { privateKey } = await generateKeyPair("EdDSA");
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "EdDSA", kid: "unknown" })
      .setSubject("synthetic-user")
      .setIssuer(OAUTH_ISSUER)
      .setAudience(MCP_RESOURCE)
      .setExpirationTime("1h")
      .sign(privateKey);
    const verify = createMcpTokenVerifier({
      verifyAccessToken: verifyJwsAccessToken,
      verificationOptions: {
        jwksFetch: () => fetchJwks(ctx.db),
        jwksCacheKey: {},
        verifyOptions: { issuer: OAUTH_ISSUER, audience: MCP_RESOURCE },
      },
      reportRejection: () => {},
    });
    const request = new Request(MCP_RESOURCE, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await verify(request)).toBeNull();
    const stored = await getDb(ctx.db).select().from(authSchema.jwks);
    expect(stored).toEqual([]);
  });
});
