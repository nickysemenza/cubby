import type { DurableObjectStorage } from "@cloudflare/workers-types";

import type { ShopStatus } from "~/contracts/shop.contract";
import { settleOutcome } from "~/server/machinery/cron-gate/policy";

import type {
  ShopOrders,
  ShopOrderSearch,
  ShopPendingFetchInput,
  ShopRead,
} from "../policy/read";

type Credential = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  clientId: string;
  authMode: "device";
  scopes: string;
  accountEmail: string | null;
};

type PendingDevice = NonNullable<ShopStatus["device"]> & {
  kind: "device";
  deviceCode: string;
  intervalMs: number;
};
export type ShopAccount = {
  credential: Credential | null;
  pending: PendingDevice | null;
  issue: string | null;
};

export const ALARM_FETCH_PACE_MS = 60_000;
/** Shop throttles accounts on a rolling multi-hour/24h window; back off up to 24h so repeated probes do not keep extending it. */
const SHOP_MAX_BACKOFF_MS = 24 * 60 * 60_000;
const PENDING_FETCH_PREFIX = "pendingFetch:";
const PREFETCHED_PREFIX = "prefetched:";
export const PREFETCH_TTL_MS = 30 * 60_000;
export const PREFETCH_WAKE_RETRY_MS = 60_000;

export type PendingShopFetch = ShopPendingFetchInput;
export type PrefetchedShopFetch = {
  runId: string;
  generation: number;
  requestKey: string;
  fetchedAt: number;
  lastWakeAt: number;
  response: ShopRead<ShopOrders>;
};

export function shopSearchCacheKey(request: ShopOrderSearch): string {
  return JSON.stringify({
    q: request.query ?? null,
    s: request.filters?.status ?? null,
    f: request.filters?.date?.from ?? null,
    t: request.filters?.date?.to ?? null,
    c: request.pagination?.cursor ?? null,
    l: request.pagination?.limit ?? null,
  });
}

/** Light polls (tracking, incremental) go before backfill pages, oldest first. */
export function comparePendingFetches(
  a: Pick<PendingShopFetch, "mode" | "readyAt">,
  b: Pick<PendingShopFetch, "mode" | "readyAt">,
) {
  const rank = (mode: PendingShopFetch["mode"]) =>
    mode === "backfill" ? 1 : 0;
  return rank(a.mode) - rank(b.mode) || a.readyAt - b.readyAt;
}

export class ShopAccountStore {
  constructor(private readonly storage: DurableObjectStorage) {}
  async read(): Promise<ShopAccount> {
    return (
      (await this.storage.get<ShopAccount>("account")) ?? {
        credential: null,
        pending: null,
        issue: null,
      }
    );
  }
  save(value: ShopAccount) {
    return this.storage.put("account", value);
  }
  async retryAfterMs() {
    const until = await this.storage.get<number>("retryAt");
    return Math.max(0, (until ?? 0) - Date.now());
  }
  async nextAllowedAtMs(): Promise<number> {
    return (await this.storage.get<number>("nextAllowedAt")) ?? 0;
  }
  async paceDelayMs(now = Date.now()): Promise<number> {
    const until = await this.nextAllowedAtMs();
    return Math.max(0, until - now);
  }
  async recordPacedFetch(now = Date.now(), paceMs = ALARM_FETCH_PACE_MS) {
    const target = now + paceMs;
    await this.storage.transaction(async (tx) => {
      const prev = (await tx.get<number>("nextAllowedAt")) ?? 0;
      const next = Math.max(prev, target);
      await tx.put("nextAllowedAt", next);
      const pending = await tx.list<PendingShopFetch>({
        prefix: PENDING_FETCH_PREFIX,
      });
      for (const [key, entry] of pending) {
        if (entry.readyAt < next) {
          await tx.put(key, { ...entry, readyAt: next });
        }
      }
    });
  }
  async gate() {
    const stats = await this.storage.get<number>([
      "retryAt",
      "upstream429Count",
      "localDeferralCount",
    ]);
    const until = stats.get("retryAt") ?? 0;
    return {
      retryAt: until > Date.now() ? new Date(until).toISOString() : null,
      upstream429Count: stats.get("upstream429Count") ?? 0,
      localDeferralCount: stats.get("localDeferralCount") ?? 0,
    };
  }
  async gateDetails() {
    const stats = await this.storage.get<number | string>([
      "retryAt",
      "upstream429Count",
      "localDeferralCount",
      "consecutiveLimits",
      "lastErrorDetail",
      "gateUpdatedAt",
    ]);
    const until = Number(stats.get("retryAt") ?? 0);
    const pending = await this.listPendingFetches();
    const updatedAt = Number(stats.get("gateUpdatedAt") ?? 0);
    const detail = stats.get("lastErrorDetail");
    return {
      retryAt: until > Date.now() ? new Date(until).toISOString() : null,
      upstream429Count: Number(stats.get("upstream429Count") ?? 0),
      localDeferralCount: Number(stats.get("localDeferralCount") ?? 0),
      streak: Number(stats.get("consecutiveLimits") ?? 0),
      lastErrorDetail: typeof detail === "string" ? detail : null,
      waitingRunCount: pending.length,
      updatedAt: updatedAt > 0 ? new Date(updatedAt).toISOString() : null,
    };
  }
  async recordErrorDetail(detail: string | undefined) {
    if (!detail) return;
    await this.storage.put("lastErrorDetail", detail);
    await this.storage.put("gateUpdatedAt", Date.now());
  }
  async recordDeferral() {
    await this.storage.transaction(async (tx) =>
      tx.put(
        "localDeferralCount",
        ((await tx.get<number>("localDeferralCount")) ?? 0) + 1,
      ),
    );
  }
  async limit(ms: number, upstream = true) {
    return this.storage.transaction(async (tx) => {
      const now = Date.now();
      const settled = settleOutcome(
        {
          streak: (await tx.get<number>("consecutiveLimits")) ?? 0,
          blockedUntilMs: (await tx.get<number>("retryAt")) ?? null,
          upstream429Count: (await tx.get<number>("upstream429Count")) ?? 0,
        },
        {
          kind: "rate_limited",
          baseMs: ms,
          retryAfterMs: ms,
          maxBackoffMs: SHOP_MAX_BACKOFF_MS,
          upstream,
        },
        now,
      );
      const until = settled.blockedUntilMs ?? now;
      await tx.put("consecutiveLimits", settled.streak);
      if (upstream) await tx.put("upstream429Count", settled.upstream429Count);
      await tx.put("retryAt", until);
      await tx.put("gateUpdatedAt", now);
      return until - now;
    });
  }
  async clearLimitStreak() {
    if ((await this.storage.get<number>("consecutiveLimits")) !== undefined)
      await this.storage.delete("consecutiveLimits");
    if ((await this.storage.get<string>("lastErrorDetail")) !== undefined)
      await this.storage.delete("lastErrorDetail");
    await this.storage.put("gateUpdatedAt", Date.now());
  }
  async clearRateLimit(now = Date.now()) {
    await this.storage.transaction(async (tx) => {
      await tx.delete([
        "retryAt",
        "nextAllowedAt",
        "consecutiveLimits",
        "lastErrorDetail",
      ]);
      await tx.put("gateUpdatedAt", now);
      const pending = await tx.list<PendingShopFetch>({
        prefix: PENDING_FETCH_PREFIX,
      });
      const entries = [...pending.values()].sort(comparePendingFetches);
      // Release the first queued fetch immediately and stagger any others so
      // clearing a stale backoff cannot burst concurrent runs against Shop.
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const targetReadyAt =
          i === 0
            ? Math.min(entry.readyAt, now)
            : now + i * ALARM_FETCH_PACE_MS;
        if (entry.readyAt !== targetReadyAt) {
          await tx.put(PENDING_FETCH_PREFIX + entry.runId, {
            ...entry,
            readyAt: targetReadyAt,
          });
        }
      }
    });
  }
  async pacePendingFetches(minReadyAt: number) {
    await this.storage.transaction(async (tx) => {
      const pending = await tx.list<PendingShopFetch>({
        prefix: PENDING_FETCH_PREFIX,
      });
      for (const [key, entry] of pending) {
        if (entry.readyAt < minReadyAt) {
          await tx.put(key, { ...entry, readyAt: minReadyAt });
        }
      }
    });
  }
  async schedulePendingFetch(entry: PendingShopFetch): Promise<boolean> {
    return this.storage.transaction(async (tx) => {
      const pendingKey = PENDING_FETCH_PREFIX + entry.runId;
      const prefetchedKey = PREFETCHED_PREFIX + entry.runId;
      const [existingPending, existingPrefetched, nextAllowedAt] =
        await Promise.all([
          tx.get<PendingShopFetch>(pendingKey),
          tx.get<PrefetchedShopFetch>(prefetchedKey),
          tx.get<number>("nextAllowedAt"),
        ]);
      // Fence: never let an older generation overwrite a newer pending or prefetched entry.
      if (
        (existingPending && existingPending.generation > entry.generation) ||
        (existingPrefetched && existingPrefetched.generation > entry.generation)
      ) {
        return false;
      }
      const readyAt =
        nextAllowedAt && nextAllowedAt > entry.readyAt
          ? nextAllowedAt
          : entry.readyAt;
      await tx.put(pendingKey, { ...entry, readyAt });
      await tx.delete(prefetchedKey);
      return true;
    });
  }
  async pendingFetch(
    runId: string,
    generation: number,
    request: ShopOrderSearch,
  ): Promise<PendingShopFetch | null> {
    const entry = await this.storage.get<PendingShopFetch>(
      PENDING_FETCH_PREFIX + runId,
    );
    return entry &&
      entry.generation === generation &&
      shopSearchCacheKey(entry.request) === shopSearchCacheKey(request)
      ? entry
      : null;
  }
  async listPendingFetches(): Promise<PendingShopFetch[]> {
    const entries = await this.storage.list<PendingShopFetch>({
      prefix: PENDING_FETCH_PREFIX,
    });
    return [...entries.values()];
  }
  async deletePendingFetch(runId: string, generation?: number) {
    const key = PENDING_FETCH_PREFIX + runId;
    if (generation === undefined) {
      await this.storage.delete(key);
      return;
    }
    await this.storage.transaction(async (tx) => {
      const existing = await tx.get<PendingShopFetch>(key);
      if (existing && existing.generation <= generation) {
        await tx.delete(key);
      }
    });
  }
  async savePrefetched(entry: PrefetchedShopFetch): Promise<boolean> {
    return this.storage.transaction(async (tx) => {
      const pendingKey = PENDING_FETCH_PREFIX + entry.runId;
      const prefetchedKey = PREFETCHED_PREFIX + entry.runId;
      const [existingPending, existingPrefetched] = await Promise.all([
        tx.get<PendingShopFetch>(pendingKey),
        tx.get<PrefetchedShopFetch>(prefetchedKey),
      ]);
      // Fence: a newer generation scheduled or prefetched while this request was in flight.
      if (
        (existingPending && existingPending.generation > entry.generation) ||
        (existingPrefetched && existingPrefetched.generation > entry.generation)
      ) {
        return false;
      }
      // If pending was already cancelled or replaced by a different request at the same generation, drop stale result.
      if (
        !existingPending ||
        existingPending.generation !== entry.generation ||
        shopSearchCacheKey(existingPending.request) !== entry.requestKey
      ) {
        return false;
      }
      await tx.put(prefetchedKey, entry);
      await tx.delete(pendingKey);
      return true;
    });
  }
  async listPrefetched(): Promise<PrefetchedShopFetch[]> {
    const entries = await this.storage.list<PrefetchedShopFetch>({
      prefix: PREFETCHED_PREFIX,
    });
    return [...entries.values()];
  }
  async updatePrefetched(entry: PrefetchedShopFetch) {
    const key = PREFETCHED_PREFIX + entry.runId;
    await this.storage.transaction(async (tx) => {
      const existing = await tx.get<PrefetchedShopFetch>(key);
      if (
        existing &&
        existing.generation === entry.generation &&
        existing.requestKey === entry.requestKey
      ) {
        await tx.put(key, entry);
      }
    });
  }
  async deletePrefetched(runId: string, generation?: number) {
    const key = PREFETCHED_PREFIX + runId;
    if (generation === undefined) {
      await this.storage.delete(key);
      return;
    }
    await this.storage.transaction(async (tx) => {
      const existing = await tx.get<PrefetchedShopFetch>(key);
      if (existing && existing.generation <= generation) {
        await tx.delete(key);
      }
    });
  }
  async consumePrefetched(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
    now = Date.now(),
  ): Promise<ShopRead<ShopOrders> | null> {
    const key = PREFETCHED_PREFIX + runId;
    return this.storage.transaction(async (tx) => {
      const entry = await tx.get<PrefetchedShopFetch>(key);
      if (!entry) return null;
      if (generation !== undefined && entry.generation !== generation) {
        // Only purge entries from an older generation; never delete a newer generation's prefetch.
        if (entry.generation < generation) {
          await tx.delete(key);
        }
        return null;
      }
      await tx.delete(key);
      if (
        entry.requestKey !== shopSearchCacheKey(request) ||
        now - entry.fetchedAt > PREFETCH_TTL_MS
      ) {
        return null;
      }
      return entry.response;
    });
  }
  async cancelFetch(runId: string, generation?: number) {
    const pendingKey = PENDING_FETCH_PREFIX + runId;
    const prefetchedKey = PREFETCHED_PREFIX + runId;
    if (generation === undefined) {
      await this.storage.delete([pendingKey, prefetchedKey]);
      return;
    }
    await this.storage.transaction(async (tx) => {
      const [pending, prefetched] = await Promise.all([
        tx.get<PendingShopFetch>(pendingKey),
        tx.get<PrefetchedShopFetch>(prefetchedKey),
      ]);
      const toDelete: string[] = [];
      if (pending && pending.generation <= generation) {
        toDelete.push(pendingKey);
      }
      if (prefetched && prefetched.generation <= generation) {
        toDelete.push(prefetchedKey);
      }
      if (toDelete.length) await tx.delete(toDelete);
    });
  }
  async clearAllFetches() {
    const [pending, prefetched] = await Promise.all([
      this.storage.list({ prefix: PENDING_FETCH_PREFIX }),
      this.storage.list({ prefix: PREFETCHED_PREFIX }),
    ]);
    const keys = [...pending.keys(), ...prefetched.keys()];
    if (keys.length) await this.storage.delete(keys);
  }
}
