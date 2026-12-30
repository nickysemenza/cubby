import type { WebFetchAttemptSummary } from "@cubby/schemas/web-fetch";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";

import { externalAccountName } from "./client";
import { ExternalAccountStore } from "./repo/store";
import type { ExternalAccountQuotaPolicy } from "./rpc";

// Synthetic member ids, credentials and Shop endpoints only.
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const PARCEL_READ: ExternalAccountQuotaPolicy = {
  bucketKey: "parcel:read",
  limit: 18,
  windowMs: HOUR_MS,
  alignment: "rolling",
};
const PARCEL_ADD: ExternalAccountQuotaPolicy = {
  bucketKey: "parcel:add",
  limit: 15,
  windowMs: DAY_MS,
  alignment: "utc_day",
};

const account = (provider: "shop" | "parcel", party = crypto.randomUUID()) =>
  env.EXTERNAL_ACCOUNT.getByName(externalAccountName(provider, party));
type Account = ReturnType<typeof account>;

const clock = Symbol.for("cubby.test.admission-clock-offset");
/** Runs `body` with the household clock at `minutes` past local midnight today. */
async function atHouseholdMinute(minutes: number, body: () => Promise<void>) {
  const holder = globalThis as { [clock]?: number };
  holder[clock] =
    householdDateTime(householdLocalDate(), minutes).getTime() - Date.now();
  try {
    await body();
  } finally {
    delete holder[clock];
  }
}

const sqlRows = (
  stub: Account,
  query: string,
  ...params: (string | number)[]
) =>
  runInDurableObject(stub, (_instance, ctx) =>
    ctx.storage.sql.exec(query, ...params).toArray(),
  );

/** Lets the synthetic device poll run now instead of after its interval. */
async function connectShop(stub: Account) {
  await stub.startDevice();
  await sqlRows(
    stub,
    "UPDATE account_state SET meta_json = json_set(meta_json, '$.pending.nextPollAt', 0)",
  );
  return stub.pollDevice();
}

const readyPendingFetch = (stub: Account, runId: string) =>
  sqlRows(
    stub,
    "UPDATE kv_buffer SET value_json = json_set(value_json, '$.readyAt', 0) WHERE key = ?",
    `shop:pendingFetch:${runId}`,
  );

describe("Shop on ExternalAccountDurableObject", () => {
  it("isolates member state, retains rotated credentials and gates rate limits through RPC", async () => {
    const first = account("shop");
    const second = account("shop");
    const pending = await first.startDevice();
    expect(pending.device).toMatchObject({ userCode: "EXAMPLE" });
    expect(JSON.stringify(pending)).not.toContain("synthetic-device");
    expect((await second.status()).device).toBeNull();
    expect((await first.pollDevice()).connected).toBe(false);
    await sqlRows(
      first,
      "UPDATE account_state SET meta_json = json_set(meta_json, '$.pending.nextPollAt', 0)",
    );
    expect(await first.pollDevice()).toMatchObject({
      connected: true,
      authMode: "device",
      accountEmail: "buyer@example.com",
      issue: null,
      device: null,
    });
    expect(await first.getAccountState()).toMatchObject({
      provider: "shop",
      connected: true,
      hasCredentials: true,
      accountLabel: "buyer@example.com",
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
    expect(await first.gateState()).toMatchObject({
      provider: "shop",
      connected: true,
      status: "rate_limited",
      retryAt: expect.any(String),
      upstream429Count: 1,
      localDeferralCount: 1,
    });
    expect(
      await first.providerGateState({
        provider: "shop",
        gateKey: "shop:LP-EXAMPLE",
        label: "Shop · Example",
      }),
    ).toMatchObject({ status: "rate_limited", upstream429Count: 1 });
    expect((await first.status()).retryAfterMs).toBeGreaterThan(0);
    expect((await second.status()).retryAfterMs).toBe(0);
    // Every Shop MCP request is traced for /system/fetches without its token.
    const traces = await env.WEB_FETCH_EGRESS.getByName("global").listAttempts({
      caller: "shop_mcp",
      limit: 200,
    });
    expect(traces.length).toBeGreaterThan(0);
    expect(traces.map((trace: WebFetchAttemptSummary) => trace.host)).toContain(
      "mcp.shop.com",
    );
    expect(
      traces.map((trace: WebFetchAttemptSummary) => trace.outcome),
    ).toContain("bot_blocked");
    expect(JSON.stringify(traces)).not.toMatch(
      /device-access|synthetic-current|synthetic-refresh|rejected-registration|Bearer/u,
    );
    expect(await first.clearRateLimit()).toMatchObject({
      status: "open",
      retryAt: null,
    });
    const [stored] = await sqlRows(
      first,
      "SELECT json_extract(credentials_json, '$.refreshToken') AS refresh FROM account_state",
    );
    expect(stored?.refresh).toBe("rejected-registration");
    await sqlRows(
      first,
      "UPDATE account_state SET credentials_json = json_set(credentials_json, '$.expiresAt', 0)",
    );
    await expect(Promise.resolve(first.searchOrders({}))).rejects.toThrow(
      "invalid_client",
    );
    expect(await first.status()).toMatchObject({
      connected: false,
      issue: expect.stringContaining("Connect again"),
    });
  });

  it("disconnects a connected member cleanly", async () => {
    const stub = account("shop");
    expect(await connectShop(stub)).toMatchObject({
      connected: true,
      authMode: "device",
      device: null,
    });
    expect(await stub.searchOrders({})).toMatchObject({ ok: true });
    expect(await stub.disconnect()).toMatchObject({
      provider: "shop",
      connected: false,
      hasCredentials: false,
    });
    expect(await stub.status()).toMatchObject({
      connected: false,
      issue: null,
    });
  });

  it("fetches pending Shop orders inside the DO alarm and caches the result before waking Postgres", async () => {
    const stub = account("shop");
    expect((await connectShop(stub)).connected).toBe(true);
    const runId = crypto.randomUUID();
    const request = {
      filters: {
        status: "all" as const,
        date: { from: "2026-01-01", to: "2026-01-14" },
      },
      pagination: { limit: 10 },
    };
    await stub.schedulePendingFetch({
      runId,
      generation: 1,
      mode: "backfill",
      request,
      readyAt: Date.now() + 1_000,
    });
    await readyPendingFetch(stub, runId);
    await runInDurableObject(stub, async (instance, ctx) => {
      const prefetched = () =>
        ctx.storage.sql
          .exec(
            "SELECT count(*) AS n FROM kv_buffer WHERE key = ?",
            `shop:prefetched:${runId}`,
          )
          .one().n;
      // During quiet hours, the DO alarm parks until 07:00 PT without fetching or waking Postgres.
      await atHouseholdMinute(60, async () => {
        await instance.alarm();
        expect(prefetched()).toBe(0);
        expect(await ctx.storage.getAlarm()).not.toBeNull();
      });
      // During daytime, the DO alarm fetches and caches the result for the Worker to consume.
      await atHouseholdMinute(12 * 60, () => instance.alarm());
      expect(prefetched()).toBe(1);
    });
    expect(await stub.consumePrefetchedOrders(runId, request, 1)).toEqual({
      state: "ready",
      response: { ok: true, data: { orders: [], shipments: [] } },
      fetchedAt: expect.any(Number),
    });
    // Consumed once and removed.
    expect(await stub.consumePrefetchedOrders(runId, request, 1)).toEqual({
      state: "none",
    });
  });

  it("fences prefetch scheduling, consumption, and cancellation by attempt generation", async () => {
    const stub = account("shop");
    expect((await connectShop(stub)).connected).toBe(true);
    const runId = crypto.randomUUID();
    const request = {
      filters: {
        status: "all" as const,
        date: { from: "2026-02-01", to: "2026-02-02" },
      },
      pagination: { limit: 10 },
    };
    const schedule = (generation: number) =>
      stub.schedulePendingFetch({
        runId,
        generation,
        mode: "backfill",
        request,
        readyAt: Date.now() + 1_000,
      });
    await schedule(2);
    // An older generation cannot overwrite or cancel generation 2's pending fetch.
    await schedule(1);
    await stub.cancelPendingFetch(runId, 1);
    const [pending] = await sqlRows(
      stub,
      "SELECT json_extract(value_json, '$.generation') AS generation FROM kv_buffer WHERE key = ?",
      `shop:pendingFetch:${runId}`,
    );
    expect(pending?.generation).toBe(2);
    await readyPendingFetch(stub, runId);
    await runInDurableObject(stub, (instance) =>
      atHouseholdMinute(12 * 60, () => instance.alarm()),
    );
    // Generation 1 cannot consume or delete generation 2's prefetched result.
    expect(await stub.consumePrefetchedOrders(runId, request, 1)).toEqual({
      state: "none",
    });
    expect(await stub.consumePrefetchedOrders(runId, request, 2)).toEqual({
      state: "ready",
      response: { ok: true, data: { orders: [], shipments: [] } },
      fetchedAt: expect.any(Number),
    });
  });
});

describe("ExternalAccountDurableObject gate and quotas", () => {
  it("backs off exponentially on consecutive rate limits and resets after a success", async () => {
    await runInDurableObject(account("shop"), (_instance, ctx) => {
      const store = new ExternalAccountStore(ctx.storage);
      const limit = {
        kind: "rate_limited" as const,
        baseMs: 60_000,
        upstream: true,
      };
      let now = Date.parse("2026-01-01T00:00:00Z");
      const waits: number[] = [];
      for (let index = 0; index < 10; index += 1) {
        const wait = store.settle(limit, now);
        waits.push(wait);
        now += wait;
      }
      expect(waits).toEqual([
        60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_840_000,
        7_680_000, 14_400_000, 14_400_000,
      ]);
      store.settle({ kind: "ok" }, now);
      now += 14_400_000;
      expect(store.settle(limit, now)).toBe(60_000);
      const last429 = new Date(now).toISOString();
      expect(store.gate(now)).toMatchObject({
        upstream429Count: 11,
        lastUpstream429At: last429,
      });
      // Neither a success nor Cubby's own deferral moves the last 429.
      now += 14_400_000;
      store.settle({ kind: "ok" }, now);
      store.settle({ ...limit, upstream: false }, now);
      expect(store.gate(now)).toMatchObject({
        upstream429Count: 11,
        lastUpstream429At: last429,
      });
    });
  });

  it("honours a provider's longer backoff cap (Shop's 24h rolling window)", async () => {
    await runInDurableObject(account("shop"), (_instance, ctx) => {
      const store = new ExternalAccountStore(ctx.storage);
      const limit = {
        kind: "rate_limited" as const,
        baseMs: 60_000,
        maxBackoffMs: 86_400_000,
        upstream: true,
      };
      let now = Date.parse("2026-01-01T00:00:00Z");
      const waits: number[] = [];
      for (let index = 0; index < 13; index += 1) {
        const wait = store.settle(limit, now);
        waits.push(wait);
        now += wait;
      }
      expect(waits.slice(7)).toEqual([
        7_680_000, 15_360_000, 30_720_000, 61_440_000, 86_400_000, 86_400_000,
      ]);
    });
  });

  it("refuses reservations while disconnected or gated and counts local deferrals", async () => {
    const stub = account("parcel");
    expect(await stub.reserveQuota({ quotas: [PARCEL_READ] })).toEqual({
      ok: false,
      reason: "disconnected",
    });
    expect(
      await stub.setCredentials({
        provider: "parcel",
        credentials: { apiKey: "synthetic-parcel-key" },
        accountLabel: "Synthetic Parcel",
      }),
    ).toMatchObject({
      provider: "parcel",
      connected: true,
      hasCredentials: true,
    });
    const admitted = await stub.reserveQuota({ quotas: [PARCEL_READ] });
    expect(admitted).toMatchObject({
      ok: true,
      credentials: { apiKey: "synthetic-parcel-key" },
      quotas: [{ bucketKey: "parcel:read", used: 1, remaining: 17 }],
    });
    expect(JSON.stringify(await stub.getAccountState())).not.toContain(
      "synthetic-parcel-key",
    );
    await stub.reportGateOutcome({
      kind: "rate_limited",
      baseMs: 60_000,
      retryAfterMs: 120_000,
      upstream: true,
      detail: "HTTP 429",
    });
    expect(await stub.reserveQuota({ quotas: [PARCEL_READ] })).toMatchObject({
      ok: false,
      reason: "rate_limited",
      retryAfterMs: expect.any(Number),
    });
    expect(await stub.gateState()).toMatchObject({
      provider: "parcel",
      status: "rate_limited",
      upstream429Count: 1,
      localDeferralCount: 1,
      lastErrorDetail: "HTTP 429",
    });
    expect(await stub.clearRateLimit()).toMatchObject({ status: "open" });
    expect(await stub.reserveQuota({ quotas: [PARCEL_READ] })).toMatchObject({
      ok: true,
      quotas: [{ used: 2 }],
    });
    expect(await stub.disconnect()).toMatchObject({
      connected: false,
      hasCredentials: false,
    });
    // A reconnected key still owes the reads it already spent.
    expect(await stub.getQuotaStatus([PARCEL_READ])).toMatchObject([
      { used: 2, remaining: 16 },
    ]);
  });

  it("holds Parcel's 18/hour rolling and 15/day UTC caps exactly, failures included", async () => {
    const stub = account("parcel");
    await stub.setCredentials({
      provider: "parcel",
      credentials: { apiKey: "synthetic-parcel-key" },
    });
    await runInDurableObject(stub, (_instance, ctx) => {
      const store = new ExternalAccountStore(ctx.storage);
      const start = Date.parse("2026-03-04T10:00:00.000Z");
      for (let index = 0; index < 18; index += 1)
        expect(store.reserve([PARCEL_READ], start + index * 60_000).ok).toBe(
          true,
        );
      expect(store.reserve([PARCEL_READ], start + 30 * 60_000)).toMatchObject({
        ok: false,
        reason: "quota_exhausted",
        bucketKey: "parcel:read",
        // The first read leaves the rolling hour at 11:00.
        retryAfterMs: 30 * 60_000,
      });
      expect(store.reserve([PARCEL_READ], start + HOUR_MS + 1).ok).toBe(true);

      // 15 adds late in the UTC day exhaust it, whether each call succeeded or not.
      const evening = Date.parse("2026-03-04T20:00:00.000Z");
      for (let index = 0; index < 15; index += 1)
        expect(store.reserve([PARCEL_ADD], evening + index).ok).toBe(true);
      const refused = store.reserve(
        [PARCEL_READ, PARCEL_ADD],
        Date.parse("2026-03-04T23:59:00.000Z"),
      );
      expect(refused).toMatchObject({
        ok: false,
        reason: "quota_exhausted",
        bucketKey: "parcel:add",
        retryAfterMs: 60_000,
      });
      // A refusal reserves nothing in any bucket.
      expect(
        store.quotaStatus(
          [PARCEL_READ],
          Date.parse("2026-03-04T23:59:00.000Z"),
        ),
      ).toMatchObject([{ used: 0, remaining: 18 }]);
      expect(
        store.reserve([PARCEL_ADD], Date.parse("2026-03-05T00:00:00.000Z")),
      ).toMatchObject({ ok: true, quotas: [{ used: 1, remaining: 14 }] });
    });
  });
});

describe("Parcel burst alarm", () => {
  const burstNextAt = async (stub: Account) => {
    const [row] = await sqlRows(
      stub,
      "SELECT json_extract(value_json, '$.nextAt') AS nextAt FROM kv_buffer WHERE key = 'external:burst'",
    );
    return row ? Number(row.nextAt) : null;
  };
  const dueNow = (stub: Account) =>
    sqlRows(
      stub,
      "UPDATE kv_buffer SET value_json = json_set(value_json, '$.nextAt', 0) WHERE key = 'external:burst'",
    );

  it("polls every 15 minutes in daytime, parks through quiet hours and stops when cleared", async () => {
    const party = crypto.randomUUID();
    const stub = account("parcel", party);
    await stub.setCredentials({
      provider: "parcel",
      credentials: { apiKey: "synthetic-parcel-key" },
    });
    const burst = await stub.scheduleBurstAlarm({ ledgerPartyId: party });
    expect(burst).toMatchObject({
      ledgerPartyId: party,
      intervalMs: 15 * 60_000,
    });
    // Re-arming from the next hourly sync keeps the running cadence.
    expect(
      (await stub.scheduleBurstAlarm({ ledgerPartyId: party })).nextAt,
    ).toBe(burst.nextAt);

    await dueNow(stub);
    await runInDurableObject(stub, (instance) =>
      atHouseholdMinute(60, () => instance.alarm()),
    );
    // 01:00 PT: nothing is enqueued and the poll stays due for the morning.
    expect(await burstNextAt(stub)).toBe(0);
    expect(
      await runInDurableObject(stub, (_instance, ctx) =>
        ctx.storage.getAlarm(),
      ),
    ).toBeGreaterThan(Date.now());

    await runInDurableObject(stub, (instance) =>
      atHouseholdMinute(12 * 60, () => instance.alarm()),
    );
    // Noon: one poll enqueued, the next one 15 minutes out.
    const noonNext = await burstNextAt(stub);
    expect(noonNext).toBeGreaterThan(Date.now() + 14 * 60_000);
    expect(noonNext).toBeLessThanOrEqual(Date.now() + 15 * 60_000);

    await dueNow(stub);
    await runInDurableObject(stub, (instance) =>
      atHouseholdMinute(22 * 60 + 50, () => instance.alarm()),
    );
    // 22:50 PT: the next poll would land after 23:00, so it waits for 07:00.
    expect(await burstNextAt(stub)).toBeGreaterThan(Date.now() + 7 * HOUR_MS);

    await stub.clearBurstAlarm();
    expect(await burstNextAt(stub)).toBeNull();
    expect(
      await runInDurableObject(stub, (_instance, ctx) =>
        ctx.storage.getAlarm(),
      ),
    ).toBeNull();
  });

  it("never re-arms a burst that was cleared while its poll was being enqueued", async () => {
    const party = crypto.randomUUID();
    const stub = account("parcel", party);
    await stub.setCredentials({
      provider: "parcel",
      credentials: { apiKey: "synthetic-parcel-key" },
    });
    await stub.scheduleBurstAlarm({ ledgerPartyId: party });
    await dueNow(stub);
    await runInDurableObject(stub, async (instance) => {
      // The enqueue yields; a sync clears the burst before it resolves.
      Object.assign(instance, {
        enqueue: async () => {
          await instance.clearBurstAlarm();
          return true;
        },
      });
      await atHouseholdMinute(12 * 60, () => instance.alarm());
    });
    expect(await burstNextAt(stub)).toBeNull();
  });

  it("drops a disconnected Parcel burst without enqueueing or rearming", async () => {
    const party = crypto.randomUUID();
    const stub = account("parcel", party);
    await stub.setCredentials({
      provider: "parcel",
      credentials: { apiKey: "synthetic-parcel-key" },
    });
    await stub.disconnect();
    await stub.scheduleBurstAlarm({ ledgerPartyId: party });
    await dueNow(stub);
    const enqueued: unknown[] = [];
    await runInDurableObject(stub, async (instance, ctx) => {
      Object.assign(instance, {
        enqueue: async (message: unknown) => {
          enqueued.push(message);
          return true;
        },
      });
      await atHouseholdMinute(12 * 60, () => instance.alarm());
      expect(await ctx.storage.getAlarm()).toBeNull();
    });
    expect(enqueued).toEqual([]);
    expect(await burstNextAt(stub)).toBeNull();
  });

  it("drops a burst on an account that is not Parcel's", async () => {
    const party = crypto.randomUUID();
    const stub = account("shop", party);
    await connectShop(stub);
    await stub.scheduleBurstAlarm({ ledgerPartyId: party });
    await dueNow(stub);
    await runInDurableObject(stub, (instance) =>
      atHouseholdMinute(12 * 60, () => instance.alarm()),
    );
    expect(await burstNextAt(stub)).toBeNull();
  });
});

describe("ExternalAccountDurableObject account hygiene", () => {
  it("merges concurrent meta patches atomically and deletes keys set to null", async () => {
    const stub = account("parcel");
    await stub.patchAccountMeta({ provider: "parcel", patch: { kept: 1 } });
    await Promise.all([
      stub.patchAccountMeta({ provider: "parcel", patch: { first: 2 } }),
      stub.patchAccountMeta({ provider: "parcel", patch: { second: 3 } }),
      stub.patchAccountMeta({ provider: "parcel", patch: { kept: null } }),
    ]);
    expect((await stub.getAccountState()).meta).toEqual({
      first: 2,
      second: 3,
    });
  });

  it("clears a confirmed Parcel cap together with the gate", async () => {
    const stub = account("parcel");
    await stub.setCredentials({
      provider: "parcel",
      credentials: { apiKey: "synthetic-parcel-key" },
    });
    await stub.patchAccountMeta({
      provider: "parcel",
      patch: { capReachedAtMs: 1, recentDeliveryCount: 199 },
    });
    await stub.clearRateLimit();
    expect((await stub.getAccountState()).meta).toEqual({
      connectionGeneration: 1,
      recentDeliveryCount: 199,
    });
  });

  // Failure mode: an add reserved under an old key, or after the store filled,
  // still reaches Parcel.
  it("fences reservations by connection generation and a confirmed cap", async () => {
    const stub = account("parcel");
    const connect = () =>
      stub.setCredentials({
        provider: "parcel",
        credentials: { apiKey: "synthetic-parcel-key" },
      });
    await connect();
    const generation = (await stub.getAccountState()).meta.connectionGeneration;
    expect(generation).toBe(1);
    expect(
      await stub.reserveQuota({
        quotas: [PARCEL_READ],
        connectionGeneration: 1,
      }),
    ).toMatchObject({ ok: true });

    await stub.patchAccountMeta({
      provider: "parcel",
      patch: { capReachedAtMs: 1 },
    });
    expect(
      await stub.reserveQuota({
        quotas: [PARCEL_READ],
        connectionGeneration: 1,
        rejectIfCapPaused: true,
      }),
    ).toEqual({ ok: false, reason: "cap_paused" });
    // A manual add ignores the pause; Parcel's own refusal confirms it.
    expect(await stub.reserveQuota({ quotas: [PARCEL_READ] })).toMatchObject({
      ok: true,
    });

    await stub.disconnect();
    await connect();
    expect((await stub.getAccountState()).meta.connectionGeneration).toBe(3);
    expect(
      await stub.reserveQuota({
        quotas: [PARCEL_READ],
        connectionGeneration: 1,
      }),
    ).toEqual({ ok: false, reason: "disconnected" });
  });

  it("shows operator SQL the schema but never a credential row", async () => {
    const stub = account("parcel");
    await stub.setCredentials({
      provider: "parcel",
      credentials: { apiKey: "synthetic-parcel-key" },
    });
    expect(await stub.operatorSql({ kind: "schema" })).toMatchObject({
      ok: true,
    });
    for (const write of [false, true])
      expect(
        await stub.operatorSql({
          kind: "query",
          sql: write
            ? "UPDATE account_state SET account_label = ?"
            : "SELECT credentials_json FROM account_state",
          params: write ? ["synthetic"] : [],
          write,
        }),
      ).toEqual({
        ok: false,
        error: expect.stringContaining("only its schema"),
      });
  });

  it("reads an expired Shop access token without a refresh token as disconnected", async () => {
    const stub = account("shop");
    await connectShop(stub);
    expect((await stub.gateState()).connected).toBe(true);
    await sqlRows(
      stub,
      "UPDATE account_state SET credentials_json = json_set(credentials_json, '$.refreshToken', json('null'), '$.expiresAt', 0)",
    );
    expect(await stub.gateState()).toMatchObject({
      connected: false,
      status: "disconnected",
    });
    expect(
      await stub.providerGateState({
        provider: "shop",
        gateKey: "shop:LP-EXAMPLE",
        label: "Shop · Example",
      }),
    ).toMatchObject({ connected: false });
  });
});
