import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

import type { ShopAccount } from "../repo/account-store";

it("isolates member state, retains rotated credentials and gates rate limits through RPC", async () => {
  const first = env.SHOP_ACCOUNT.getByName(crypto.randomUUID());
  const second = env.SHOP_ACCOUNT.getByName(crypto.randomUUID());
  const pending = await first.startDevice();
  expect(pending.device).toMatchObject({ userCode: "EXAMPLE" });
  expect(JSON.stringify(pending)).not.toContain("synthetic-device");
  expect((await second.status()).device).toBeNull();
  expect((await first.pollDevice()).connected).toBe(false);
  await runInDurableObject(first, async (_instance, ctx) => {
    const stored = await ctx.storage.get<ShopAccount>("account");
    if (stored?.pending?.kind !== "device")
      throw new Error("Missing test device code");
    await ctx.storage.put("account", {
      ...stored,
      pending: { ...stored.pending, nextPollAt: 0 },
    });
  });
  expect(await first.pollDevice()).toMatchObject({
    connected: true,
    authMode: "device",
    accountEmail: "buyer@example.com",
    issue: null,
    device: null,
  });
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
  expect(await first.gateState()).toEqual({
    connected: false,
    retryAt: expect.any(String),
    upstream429Count: 1,
    localDeferralCount: 1,
  });
  expect((await first.status()).retryAfterMs).toBeGreaterThan(0);
  expect((await second.status()).retryAfterMs).toBe(0);
});
it("disconnects a connected member cleanly", async () => {
  const account = env.SHOP_ACCOUNT.getByName(crypto.randomUUID());
  await account.startDevice();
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
