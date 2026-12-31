import { z } from "zod";

import type { ExternalAccountStore } from "~/server/generic/external-account/repo/store";

import type {
  ShopOrders,
  ShopOrderSearch,
  ShopPendingFetchInput,
  ShopRead,
} from "../policy/read";

const credential = z.object({
  accessToken: z.string(),
  refreshToken: z.string().nullable(),
  expiresAt: z.number(),
  clientId: z.string(),
  authMode: z.literal("device"),
  scopes: z.string(),
  accountEmail: z.string().nullable(),
});
type Credential = z.infer<typeof credential>;

const pendingDevice = z.object({
  kind: z.literal("device"),
  deviceCode: z.string(),
  intervalMs: z.number(),
  verificationUrl: z.string(),
  userCode: z.string(),
  expiresAt: z.number(),
  nextPollAt: z.number(),
});
type PendingDevice = z.infer<typeof pendingDevice>;

const shopMeta = z.object({
  pending: pendingDevice.nullable().catch(null),
  issue: z.string().nullable().catch(null),
});

export type ShopAccount = {
  credential: Credential | null;
  pending: PendingDevice | null;
  issue: string | null;
};

export const ALARM_FETCH_PACE_MS = 60_000;
/** Shop throttles accounts on a rolling multi-hour/24h window; back off up to 24h so repeated probes do not keep extending it. */
const SHOP_MAX_BACKOFF_MS = 24 * 60 * 60_000;
const NEXT_ALLOWED_KEY = "shop:nextAllowedAt";
const PENDING_FETCH_PREFIX = "shop:pendingFetch:";
const PREFETCHED_PREFIX = "shop:prefetched:";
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

const searchRequest = z.custom<ShopOrderSearch>(
  (value) => typeof value === "object" && value !== null,
);
const pendingFetch = z.object({
  runId: z.string(),
  generation: z.number(),
  mode: z.enum(["incremental", "backfill", "tracking"]),
  request: searchRequest,
  readyAt: z.number(),
});
const prefetchedFetch = z.object({
  runId: z.string(),
  generation: z.number(),
  requestKey: z.string(),
  fetchedAt: z.number(),
  lastWakeAt: z.number(),
  response: z.custom<ShopRead<ShopOrders>>(
    (value) => typeof value === "object" && value !== null && "ok" in value,
  ),
});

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
export const SHOP_NEXT_ITEM_RULE =
  "New orders and tracking polls before older order history, oldest due first.";
export function comparePendingFetches(
  a: Pick<PendingShopFetch, "mode" | "readyAt">,
  b: Pick<PendingShopFetch, "mode" | "readyAt">,
) {
  const rank = (mode: PendingShopFetch["mode"]) =>
    mode === "backfill" ? 1 : 0;
  return rank(a.mode) - rank(b.mode) || a.readyAt - b.readyAt;
}

const connectedCredential = (value: Credential | null, now: number) =>
  !!value && (!!value.refreshToken || value.expiresAt > now);

/**
 * Shop's slice of its `ExternalAccountDurableObject`: the OAuth credential in
 * `credentials_json`, the device prompt and issue in `meta_json`, the 429 gate
 * in `rate_gate`, and paced pages in `kv_buffer`.
 */
export class ShopAccountStore {
  constructor(private readonly account: ExternalAccountStore) {}

  async read(): Promise<ShopAccount> {
    const state = this.account.accountState();
    const meta = shopMeta.safeParse(state.meta ?? {}).data;
    return {
      credential: credential.safeParse(this.account.credentials()).data ?? null,
      pending: meta?.pending ?? null,
      issue: meta?.issue ?? null,
    };
  }
  async save(value: ShopAccount) {
    const now = Date.now();
    this.account.writeAccount(
      {
        provider: "shop",
        connected: connectedCredential(value.credential, now),
        credentials: value.credential,
        accountLabel: value.credential?.accountEmail ?? null,
        meta: { pending: value.pending, issue: value.issue },
      },
      now,
    );
  }
  /**
   * Connected now: an access token without a refresh token stops counting the
   * moment it expires, whatever `connected` the last save stored.
   */
  isConnected(now = Date.now()): boolean {
    return connectedCredential(
      credential.safeParse(this.account.credentials()).data ?? null,
      now,
    );
  }
  async retryAfterMs() {
    return this.account.retryAfterMs();
  }
  nextAllowedAtMs(): number {
    return z.number().safeParse(this.account.getKv(NEXT_ALLOWED_KEY)).data ?? 0;
  }
  paceDelayMs(now = Date.now()): number {
    return Math.max(0, this.nextAllowedAtMs() - now);
  }
  recordPacedFetch(now = Date.now(), paceMs = ALARM_FETCH_PACE_MS) {
    this.account.transaction(() => {
      const next = Math.max(this.nextAllowedAtMs(), now + paceMs);
      this.account.setKv(NEXT_ALLOWED_KEY, next, now);
      for (const entry of this.listPendingFetches())
        if (entry.readyAt < next)
          this.writePending({ ...entry, readyAt: next }, now);
    });
  }
  waitingRunCount() {
    return this.listPendingFetches().length;
  }
  recordErrorDetail(detail: string | undefined) {
    if (detail) this.account.recordErrorDetail(detail);
  }
  recordDeferral() {
    this.account.settle({ kind: "deferred" });
  }
  async limit(ms: number, upstream = true) {
    return this.account.settle({
      kind: "rate_limited",
      baseMs: ms,
      retryAfterMs: ms,
      maxBackoffMs: SHOP_MAX_BACKOFF_MS,
      upstream,
    });
  }
  async clearLimitStreak() {
    this.account.settle({ kind: "ok" });
  }
  /** Runs inside the gate-clearing transaction. */
  releasePendingAfterClear(now = Date.now()) {
    this.account.deleteKv(NEXT_ALLOWED_KEY);
    const entries = this.listPendingFetches().sort(comparePendingFetches);
    // Release the first queued fetch immediately and stagger any others so
    // clearing a stale backoff cannot burst concurrent runs against Shop.
    entries.forEach((entry, index) => {
      const readyAt =
        index === 0
          ? Math.min(entry.readyAt, now)
          : now + index * ALARM_FETCH_PACE_MS;
      if (entry.readyAt !== readyAt)
        this.writePending({ ...entry, readyAt }, now);
    });
  }
  private writePending(entry: PendingShopFetch, now = Date.now()) {
    this.account.setKv(PENDING_FETCH_PREFIX + entry.runId, entry, now);
  }
  private pending(runId: string): PendingShopFetch | null {
    return (
      pendingFetch.safeParse(this.account.getKv(PENDING_FETCH_PREFIX + runId))
        .data ?? null
    );
  }
  private prefetched(runId: string): PrefetchedShopFetch | null {
    return (
      prefetchedFetch.safeParse(this.account.getKv(PREFETCHED_PREFIX + runId))
        .data ?? null
    );
  }
  schedulePendingFetch(entry: PendingShopFetch): boolean {
    return this.account.transaction(() => {
      const existingPending = this.pending(entry.runId);
      const existingPrefetched = this.prefetched(entry.runId);
      // Fence: never let an older generation overwrite a newer pending or prefetched entry.
      if (
        (existingPending && existingPending.generation > entry.generation) ||
        (existingPrefetched && existingPrefetched.generation > entry.generation)
      )
        return false;
      const nextAllowedAt = this.nextAllowedAtMs();
      this.writePending({
        ...entry,
        readyAt: Math.max(nextAllowedAt, entry.readyAt),
      });
      this.account.deleteKv(PREFETCHED_PREFIX + entry.runId);
      return true;
    });
  }
  pendingFetch(
    runId: string,
    generation: number,
    request: ShopOrderSearch,
  ): PendingShopFetch | null {
    const entry = this.pending(runId);
    return entry &&
      entry.generation === generation &&
      shopSearchCacheKey(entry.request) === shopSearchCacheKey(request)
      ? entry
      : null;
  }
  listPendingFetches(): PendingShopFetch[] {
    return this.account
      .listKv(PENDING_FETCH_PREFIX)
      .flatMap(({ value }) => pendingFetch.safeParse(value).data ?? []);
  }
  deletePendingFetch(runId: string, generation?: number) {
    this.account.transaction(() => {
      const existing = this.pending(runId);
      if (
        generation === undefined ||
        (existing && existing.generation <= generation)
      )
        this.account.deleteKv(PENDING_FETCH_PREFIX + runId);
    });
  }
  savePrefetched(entry: PrefetchedShopFetch): boolean {
    return this.account.transaction(() => {
      const existingPending = this.pending(entry.runId);
      const existingPrefetched = this.prefetched(entry.runId);
      // Fence: a newer generation scheduled or prefetched while this request was in flight.
      if (
        (existingPending && existingPending.generation > entry.generation) ||
        (existingPrefetched && existingPrefetched.generation > entry.generation)
      )
        return false;
      // If pending was already cancelled or replaced by a different request at the same generation, drop stale result.
      if (
        !existingPending ||
        existingPending.generation !== entry.generation ||
        shopSearchCacheKey(existingPending.request) !== entry.requestKey
      )
        return false;
      this.account.setKv(PREFETCHED_PREFIX + entry.runId, entry);
      this.account.deleteKv(PENDING_FETCH_PREFIX + entry.runId);
      return true;
    });
  }
  listPrefetched(): PrefetchedShopFetch[] {
    return this.account
      .listKv(PREFETCHED_PREFIX)
      .flatMap(({ value }) => prefetchedFetch.safeParse(value).data ?? []);
  }
  updatePrefetched(entry: PrefetchedShopFetch) {
    this.account.transaction(() => {
      const existing = this.prefetched(entry.runId);
      if (
        existing &&
        existing.generation === entry.generation &&
        existing.requestKey === entry.requestKey
      )
        this.account.setKv(PREFETCHED_PREFIX + entry.runId, entry);
    });
  }
  deletePrefetched(runId: string, generation?: number) {
    this.account.transaction(() => {
      const existing = this.prefetched(runId);
      if (
        generation === undefined ||
        (existing && existing.generation <= generation)
      )
        this.account.deleteKv(PREFETCHED_PREFIX + runId);
    });
  }
  consumePrefetched(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
    now = Date.now(),
  ): PrefetchedShopFetch | null {
    return this.account.transaction(() => {
      const entry = this.prefetched(runId);
      if (!entry) return null;
      if (generation !== undefined && entry.generation !== generation) {
        // Only purge entries from an older generation; never delete a newer generation's prefetch.
        if (entry.generation < generation)
          this.account.deleteKv(PREFETCHED_PREFIX + runId);
        return null;
      }
      this.account.deleteKv(PREFETCHED_PREFIX + runId);
      if (
        entry.requestKey !== shopSearchCacheKey(request) ||
        now - entry.fetchedAt > PREFETCH_TTL_MS
      )
        return null;
      return entry;
    });
  }
  cancelFetch(runId: string, generation?: number) {
    this.account.transaction(() => {
      const pending = this.pending(runId);
      const prefetched = this.prefetched(runId);
      if (
        generation === undefined ||
        (pending && pending.generation <= generation)
      )
        this.account.deleteKv(PENDING_FETCH_PREFIX + runId);
      if (
        generation === undefined ||
        (prefetched && prefetched.generation <= generation)
      )
        this.account.deleteKv(PREFETCHED_PREFIX + runId);
    });
  }
}
