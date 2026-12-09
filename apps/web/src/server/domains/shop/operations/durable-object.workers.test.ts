import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";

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
  expect(await first.getOrder("rate-limited-order")).toMatchObject({
    ok: false,
    code: "shop_rate_limited",
    retryAfterMs: expect.any(Number),
  });
  // A gated authenticated read reaches neither refresh nor the MCP server.
  expect(await first.searchOrders({})).toMatchObject({
    ok: false,
    code: "shop_rate_limited",
  });
  expect(await first.gateState()).toEqual({
    connected: true,
    retryAt: expect.any(String),
    upstream429Count: 1,
    localDeferralCount: 1,
  });
  expect((await first.status()).retryAfterMs).toBeGreaterThan(0);
  expect((await second.status()).retryAfterMs).toBe(0);
  await first.clearRateLimit();
  await runInDurableObject(first, async (_instance, ctx) => {
    const account = await ctx.storage.get<ShopAccount>("account");
    expect(account?.credential?.refreshToken).toBe("rejected-registration");
    if (!account?.credential) throw new Error("Missing test credential");
    await ctx.storage.put("account", {
      ...account,
      credential: { ...account.credential, expiresAt: 0 },
    });
  });
  await expect(Promise.resolve(first.searchOrders({}))).rejects.toThrow(
    "invalid_client",
  );
  expect(await first.status()).toMatchObject({
    connected: false,
    issue: expect.stringContaining("Connect again"),
  });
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
  expect(await account.searchOrders({})).toMatchObject({ ok: true });
  expect(await account.disconnect()).toMatchObject({
    connected: false,
    issue: null,
  });
});

it("fetches pending Shop orders inside the DO alarm and caches the result before waking Postgres", async () => {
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
  expect((await account.pollDevice()).connected).toBe(true);
  const runId = crypto.randomUUID();
  const request = {
    filters: {
      status: "all" as const,
      date: { from: "2026-01-01", to: "2026-01-14" },
    },
    pagination: { limit: 10 },
  };
  await account.schedulePendingFetch({
    runId,
    generation: 1,
    mode: "backfill",
    request,
    readyAt: Date.now() + 1_000,
  });
  // During quiet hours, the DO alarm parks until 07:00 PT without fetching or waking Postgres.
  await runInDurableObject(account, async (instance, ctx) => {
    const clock = Symbol.for("cubby.test.admission-clock-offset");
    const holder = globalThis as { [clock]?: number };
    const key = `pendingFetch:${runId}`;
    const entry = await ctx.storage.get<Record<string, unknown>>(key);
    expect(entry).toBeDefined();
    await ctx.storage.put(key, { ...entry, readyAt: 0 });
    holder[clock] =
      householdDateTime(householdLocalDate(), 1 * 60).getTime() - Date.now();
    try {
      await instance.alarm();
      expect(await ctx.storage.get(`prefetched:${runId}`)).toBeUndefined();
      expect(await ctx.storage.getAlarm()).not.toBeNull();
    } finally {
      delete holder[clock];
    }
    // During daytime, the DO alarm fetches and caches the result for the Worker to consume.
    holder[clock] =
      householdDateTime(householdLocalDate(), 12 * 60).getTime() - Date.now();
    try {
      await instance.alarm();
    } finally {
      delete holder[clock];
    }
  });
  const prefetched = await account.consumePrefetchedOrders(runId, request, 1);
  expect(prefetched).toEqual({
    state: "ready",
    response: { ok: true, data: { orders: [], shipments: [] } },
  });
  // Consumed once and removed.
  expect(await account.consumePrefetchedOrders(runId, request, 1)).toEqual({
    state: "none",
  });
});

it("fences prefetch scheduling, consumption, and cancellation by attempt generation", async () => {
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
  expect((await account.pollDevice()).connected).toBe(true);
  const runId = crypto.randomUUID();
  const request = {
    filters: {
      status: "all" as const,
      date: { from: "2026-02-01", to: "2026-02-02" },
    },
    pagination: { limit: 10 },
  };
  await account.schedulePendingFetch({
    runId,
    generation: 2,
    mode: "backfill",
    request,
    readyAt: Date.now() + 1_000,
  });
  // An older generation cannot overwrite or cancel generation 2's pending fetch.
  await account.schedulePendingFetch({
    runId,
    generation: 1,
    mode: "backfill",
    request,
    readyAt: Date.now() + 1_000,
  });
  await account.cancelPendingFetch(runId, 1);

  await runInDurableObject(account, async (instance, ctx) => {
    const clock = Symbol.for("cubby.test.admission-clock-offset");
    const holder = globalThis as { [clock]?: number };
    const key = `pendingFetch:${runId}`;
    const entry = await ctx.storage.get<{ generation: number }>(key);
    expect(entry?.generation).toBe(2);
    await ctx.storage.put(key, { ...entry, readyAt: 0 });
    holder[clock] =
      householdDateTime(householdLocalDate(), 12 * 60).getTime() - Date.now();
    try {
      await instance.alarm();
    } finally {
      delete holder[clock];
    }
  });

  // Generation 1 cannot consume or delete generation 2's prefetched result.
  expect(await account.consumePrefetchedOrders(runId, request, 1)).toEqual({
    state: "none",
  });
  // Generation 2 still consumes its cached response cleanly.
  expect(await account.consumePrefetchedOrders(runId, request, 2)).toEqual({
    state: "ready",
    response: { ok: true, data: { orders: [], shipments: [] } },
  });
});
