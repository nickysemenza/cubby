import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

import type { ShopAccount } from "../repo/account-store";

it("isolates single-use PKCE state, retains rotated credentials and refuses the next call through RPC", async () => {
  const first = env.SHOP_ACCOUNT.getByName(crypto.randomUUID());
  const second = env.SHOP_ACCOUNT.getByName(crypto.randomUUID());
  const url = new URL(await first.startCimd("https://member.example"));
  const state = url.searchParams.get("state")!;
  const code = url.searchParams.get("code_challenge")!;
  await expect(Promise.resolve(second.finishCimd(state, code))).rejects.toThrow(
    "expired",
  );
  expect(await first.finishCimd(state, code)).toMatchObject({
    connected: true,
    authMode: "cimd",
    accountEmail: "buyer@example.com",
    issue: null,
  });
  await expect(Promise.resolve(first.finishCimd(state, code))).rejects.toThrow(
    "expired",
  );
  const reads = await Promise.all([
    first.searchOrders({}),
    first.searchOrders({}),
  ]);
  expect(reads).toEqual(
    Array.from({ length: 2 }, () => ({
      ok: true,
      data: { orders: [], shipments: [] },
    })),
  );
  await runInDurableObject(first, async (_instance, ctx) => {
    const account = await ctx.storage.get<ShopAccount>("account");
    expect(account?.credential?.refreshToken).toBe("rejected-registration");
    if (!account?.credential) throw new Error("Missing test credential");
    await ctx.storage.put("account", {
      ...account,
      credential: { ...account.credential, expiresAt: 0 },
    });
  });
  await expect(Promise.resolve(first.getAccount())).rejects.toThrow(
    "invalid_client",
  );
  expect(await first.status()).toMatchObject({
    connected: false,
    issue: expect.stringContaining("Connect again"),
  });
  expect(await first.getProduct("synthetic-product")).toMatchObject({
    ok: false,
    code: "shop_rate_limited",
    retryAfterMs: expect.any(Number),
  });
  // A gated authenticated read reaches neither refresh nor the MCP server.
  expect(await first.getAccount()).toMatchObject({
    ok: false,
    code: "shop_rate_limited",
  });
  expect((await first.status()).retryAfterMs).toBeGreaterThan(0);
  expect((await second.status()).retryAfterMs).toBe(0);
});
it("starts and polls device sign-in on the member stub without exposing renewable secrets", async () => {
  const account = env.SHOP_ACCOUNT.getByName(crypto.randomUUID());
  const status = await account.startDevice();
  expect(status.device).toMatchObject({ userCode: "EXAMPLE" });
  expect(JSON.stringify(status)).not.toContain("synthetic-device");
  expect((await account.pollDevice()).connected).toBe(false);
  await runInDurableObject(account, async (_instance, ctx) => {
    const stored = await ctx.storage.get<ShopAccount>("account");
    if (stored?.pending?.kind !== "device")
      throw new Error("Missing test device code");
    await ctx.storage.put("account", {
      ...stored,
      pending: { ...stored.pending, nextPollAt: 0 },
    });
  });
  expect(await account.pollDevice()).toMatchObject({
    connected: true,
    authMode: "device",
    device: null,
  });
  expect(await account.getAccount()).toMatchObject({ ok: true });
  expect(await account.disconnect()).toMatchObject({
    connected: false,
    issue: null,
  });
});
