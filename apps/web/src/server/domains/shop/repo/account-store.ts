import type { DurableObjectStorage } from "@cloudflare/workers-types";

import type { ShopStatus } from "~/contracts/shop.contract";

import type {
  ShopOrders,
  ShopOrderSearch,
  ShopPendingFetchHost,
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

const MAX_RATE_LIMIT_BACKOFF_MS = 4 * 60 * 60_000;
export const ALARM_FETCH_PACE_MS = 60_000;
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
  host?: ShopPendingFetchHost;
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
      const streak = (await tx.get<number>("consecutiveLimits")) ?? 0;
      const backedOffMs = Math.max(
        ms,
        Math.min(MAX_RATE_LIMIT_BACKOFF_MS, ms * 2 ** Math.min(streak, 8)),
      );
      const until = Math.max(
        (await tx.get<number>("retryAt")) ?? 0,
        Date.now() + backedOffMs,
      );
      await tx.put("consecutiveLimits", streak + 1);
      if (upstream)
        await tx.put(
          "upstream429Count",
          ((await tx.get<number>("upstream429Count")) ?? 0) + 1,
        );
      await tx.put("retryAt", until);
      await tx.put("gateUpdatedAt", Date.now());
      return until - Date.now();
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
      await tx.delete(["retryAt", "consecutiveLimits", "lastErrorDetail"]);
      await tx.put("gateUpdatedAt", now);
      const pending = await tx.list<PendingShopFetch>({
        prefix: PENDING_FETCH_PREFIX,
      });
      const entries = [...pending.values()].sort((a, b) => {
        if (a.mode !== b.mode) return a.mode === "incremental" ? -1 : 1;
        return a.readyAt - b.readyAt;
      });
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
  async schedulePendingFetch(entry: PendingShopFetch) {
    await this.storage.transaction(async (tx) => {
      await tx.put(PENDING_FETCH_PREFIX + entry.runId, entry);
      await tx.delete(PREFETCHED_PREFIX + entry.runId);
    });
  }
  async listPendingFetches(): Promise<PendingShopFetch[]> {
    const entries = await this.storage.list<PendingShopFetch>({
      prefix: PENDING_FETCH_PREFIX,
    });
    return [...entries.values()];
  }
  async deletePendingFetch(runId: string) {
    await this.storage.delete(PENDING_FETCH_PREFIX + runId);
  }
  async savePrefetched(entry: PrefetchedShopFetch) {
    await this.storage.transaction(async (tx) => {
      await tx.put(PREFETCHED_PREFIX + entry.runId, entry);
      await tx.delete(PENDING_FETCH_PREFIX + entry.runId);
    });
  }
  async listPrefetched(): Promise<PrefetchedShopFetch[]> {
    const entries = await this.storage.list<PrefetchedShopFetch>({
      prefix: PREFETCHED_PREFIX,
    });
    return [...entries.values()];
  }
  async updatePrefetched(entry: PrefetchedShopFetch) {
    await this.storage.put(PREFETCHED_PREFIX + entry.runId, entry);
  }
  async deletePrefetched(runId: string) {
    await this.storage.delete(PREFETCHED_PREFIX + runId);
  }
  async consumePrefetched(
    runId: string,
    request: ShopOrderSearch,
    now = Date.now(),
  ): Promise<ShopRead<ShopOrders> | null> {
    const key = PREFETCHED_PREFIX + runId;
    const entry = await this.storage.get<PrefetchedShopFetch>(key);
    if (!entry) return null;
    await this.storage.delete(key);
    if (
      entry.requestKey !== shopSearchCacheKey(request) ||
      now - entry.fetchedAt > PREFETCH_TTL_MS
    )
      return null;
    return entry.response;
  }
  async cancelFetch(runId: string) {
    await this.storage.delete([
      PENDING_FETCH_PREFIX + runId,
      PREFETCHED_PREFIX + runId,
    ]);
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
