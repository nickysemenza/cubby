// The global Worker binding types reach this contract. Keep its imports
// type-only and independent of the Durable Object implementation.
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import type { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import type { z } from "zod";

import type { ShopStatus } from "~/domains/shop/shop.contract";

/** A provider account Cubby holds per member: `${provider}:${ledgerPartyId}`. */
export type ExternalAccountProvider = "shop" | "parcel";

/** Every account object sits near the household (and Neon). */
export const EXTERNAL_ACCOUNT_LOCATION_HINT = "wnam";

export type ExternalAccountJson = z.JSONType;
export type ExternalAccountJsonObject = { [key: string]: z.JSONType };

export type ExternalAccountState = {
  provider: ExternalAccountProvider | null;
  connected: boolean;
  hasCredentials: boolean;
  accountLabel: string | null;
  meta: ExternalAccountJsonObject | null;
  updatedAt: string | null;
};

/** Meta keys to merge; `null` deletes a key. */
export type ExternalAccountMetaPatch = { [key: string]: z.JSONType | null };

export type ExternalAccountStatePatch = {
  provider: ExternalAccountProvider;
  connected?: boolean;
  accountLabel?: string | null;
  meta?: ExternalAccountJsonObject | null;
};

/** The provider gate as the account object holds it (ADR 0034). */
export type ExternalAccountGate = {
  provider: ExternalAccountProvider | null;
  connected: boolean;
  status: "open" | "rate_limited" | "funding" | "disconnected";
  retryAt: string | null;
  streak: number;
  upstream429Count: number;
  localDeferralCount: number;
  lastErrorDetail: string | null;
  updatedAt: string | null;
};

export type ExternalAccountGateOutcome =
  | { kind: "ok" }
  | { kind: "deferred"; detail?: string | null }
  | {
      kind: "rate_limited" | "funding";
      baseMs: number;
      retryAfterMs?: number | null;
      /** Caps the exponential backoff; defaults to the cron-gate policy cap. */
      maxBackoffMs?: number;
      /** True for a provider refusal (HTTP 429); false for a local backoff. */
      upstream: boolean;
      detail?: string | null;
    };

/**
 * One provider cap. `rolling` keeps the last `windowMs` of admissions;
 * `utc_day` counts from the start of the current UTC window, the way a
 * provider's daily quota resets. Every reservation counts, failures included.
 */
export type ExternalAccountQuotaPolicy = {
  bucketKey: string;
  limit: number;
  windowMs: number;
  alignment: "rolling" | "utc_day";
};

export type ExternalAccountQuotaStatus = ExternalAccountQuotaPolicy & {
  used: number;
  remaining: number;
  /** When the next admission frees up; null while capacity remains. */
  resetAt: string | null;
};

export type ExternalAccountReservation =
  | {
      ok: true;
      quotas: ExternalAccountQuotaStatus[];
      /** The provider credentials, handed out only with an admitted call. */
      credentials: ExternalAccountJsonObject | null;
    }
  /** Disconnected, or connected again since the caller's `connectionGeneration`. */
  | { ok: false; reason: "disconnected" }
  /** `rejectIfCapPaused` and the provider's store is full. */
  | { ok: false; reason: "cap_paused" }
  | {
      ok: false;
      reason: "rate_limited" | "funding";
      retryAfterMs: number;
    }
  | {
      ok: false;
      reason: "quota_exhausted";
      bucketKey: string;
      retryAfterMs: number;
      quotas: ExternalAccountQuotaStatus[];
    };

export type ExternalAccountReserveOptions = {
  /** Refuse unless the connection is still this generation (see `connectionGeneration` in meta). */
  connectionGeneration?: number;
  /** Refuse while the provider's store is full (`capReachedAtMs` in meta). */
  rejectIfCapPaused?: boolean;
};

/** Daytime burst polling: the object enqueues a provider sync every interval. */
export type ExternalAccountBurst = {
  ledgerPartyId: string;
  intervalMs: number;
  nextAt: string;
  expiresAt: string;
};

export interface ExternalAccountCoreRpc {
  getAccountState(): Promise<ExternalAccountState>;
  setAccountState(
    patch: ExternalAccountStatePatch,
  ): Promise<ExternalAccountState>;
  /**
   * Merges keys into `meta` inside one transaction, so concurrent callers never
   * lose each other's keys to a read-modify-write across two calls.
   */
  patchAccountMeta(input: {
    provider: ExternalAccountProvider;
    patch: ExternalAccountMetaPatch;
  }): Promise<ExternalAccountState>;
  /**
   * Stores (or with `null` clears) the provider credentials and connection,
   * bumping the connection generation in `meta`.
   */
  setCredentials(input: {
    provider: ExternalAccountProvider;
    credentials: ExternalAccountJsonObject | null;
    accountLabel?: string | null;
  }): Promise<ExternalAccountState>;
  /** Clears credentials, buffers and alarms and bumps the generation; Shop also revokes its grant. */
  disconnect(): Promise<ExternalAccountState>;
  gateState(): Promise<ExternalAccountGate>;
  providerGateState(input: {
    provider: ProviderGateState["provider"];
    gateKey: string;
    label: string;
  }): Promise<ProviderGateState>;
  reportGateOutcome(
    outcome: ExternalAccountGateOutcome,
  ): Promise<ExternalAccountGate>;
  clearRateLimit(): Promise<ExternalAccountGate>;
  /** Checks the gate and every quota, then reserves all of them, atomically. */
  reserveQuota(
    input: {
      quotas: readonly ExternalAccountQuotaPolicy[];
    } & ExternalAccountReserveOptions,
  ): Promise<ExternalAccountReservation>;
  getQuotaStatus(
    quotas: readonly ExternalAccountQuotaPolicy[],
  ): Promise<ExternalAccountQuotaStatus[]>;
  getKv(key: string): Promise<ExternalAccountJson | null>;
  setKv(key: string, value: ExternalAccountJson): Promise<void>;
  deleteKv(key: string): Promise<boolean>;
  scheduleBurstAlarm(input: {
    ledgerPartyId: string;
    intervalMs?: number;
    untilMs?: number;
  }): Promise<ExternalAccountBurst>;
  clearBurstAlarm(): Promise<void>;
  /** The armed daytime burst, or null when none is armed. */
  burstState(): Promise<ExternalAccountBurst | null>;
}

export type ShopOrderSearch = {
  query?: string;
  filters?: {
    status?: "all" | "in_progress";
    date?: { from?: string; to?: string };
  };
  pagination?: { cursor?: string; limit?: number };
};

export type ShopSyncMode = "incremental" | "backfill" | "tracking";

export type ShopPendingFetchInput = {
  runId: string;
  generation: number;
  mode: ShopSyncMode;
  request: ShopOrderSearch;
  readyAt: number;
};

export type ShopRecord = Record<string, z.JSONType>;

export type ShopOrders = ShopRecord & {
  orders?: ShopRecord[];
  shipments?: ShopRecord[];
};

export type ShopRead<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: "shop_rate_limited";
      source: z.infer<typeof shopRateLimitSource>;
      retryAfterMs: number;
      detail?: string;
    }
  | {
      ok: false;
      code: "upstream_response_rejected";
      detail?: string;
    };

/** What the account DO holds for one Run's next page. */
export type ShopPrefetchState =
  | { state: "ready"; response: ShopRead<ShopOrders> }
  | { state: "pending"; readyAt: number }
  | { state: "none" };

/**
 * Shop's RPC on its `ExternalAccountDurableObject` (`shop:<ledgerPartyId>`).
 * The gate, `clearRateLimit` and `disconnect` are the account object's own.
 */
export interface ShopAccountRpc {
  status(): Promise<ShopStatus>;
  startDevice(): Promise<ShopStatus>;
  pollDevice(): Promise<ShopStatus>;
  searchOrders(
    input: ShopOrderSearch,
    options?: { paced?: boolean },
  ): Promise<ShopRead<ShopOrders>>;
  schedulePendingFetch(input: ShopPendingFetchInput): Promise<void>;
  consumePrefetchedOrders(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
  ): Promise<ShopPrefetchState>;
  cancelPendingFetch(runId: string, generation?: number): Promise<void>;
  getOrder(id: string): Promise<ShopRead<ShopOrders>>;
}

export interface ExternalAccountRpc
  extends ExternalAccountCoreRpc, ShopAccountRpc {}
