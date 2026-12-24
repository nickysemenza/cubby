import type { ProviderGateStatus } from "@cubby/schemas/provider-gate";

export type CronGateProviderKey = string;

export type CronGateAdmission =
  | { admitted: true }
  | {
      admitted: false;
      cause: "funding" | "rate_limited" | "quiet_hours";
      retryAtMs: number;
    };

export type CronGateProviderOutcome =
  | { kind: "ok" }
  | {
      kind: "rate_limited" | "funding";
      baseMs?: number;
      retryAfterMs?: number | null;
      upstream?: boolean;
    };

export type CronGateProviderState = {
  provider: string;
  status: Extract<ProviderGateStatus, "open" | "rate_limited" | "funding">;
  streak: number;
  blockedUntilMs: number | null;
  upstream429Count: number;
  updatedAtMs: number;
};

export type CronGateSlotResult =
  | { acquired: true; activeCount: number; expiresAtMs: number }
  | {
      acquired: false;
      /**
       * `already_held`: the holder already works under a live lease with
       * another token; `earliestExpiryMs` is that lease's expiry.
       */
      reason: "pool_full" | "already_held";
      activeCount: number;
      earliestExpiryMs: number | null;
    };

export type CronGateSlotOptions = {
  maxSlots?: number;
  leaseMs?: number;
  nowMs?: number;
  /** Track the holder's chain progress alongside the lease. */
  progress?: CronGateSweepProgressInput;
};

export type CronGateJobKey =
  | "mailbox-discovery"
  | "tracking-link-poll"
  | "parcel-sync"
  | "calendar-sync"
  | "shop-sync"
  | "oauth-client-prune"
  | "product-cover-lookup"
  | "daily-maintenance"
  | "retention"
  | "purchase-discovery"
  | "embedding-sync"
  | "photo-embedding-sync"
  | "derived-rebuild";

export type CronGateJobRecord = {
  jobKey: CronGateJobKey;
  lastSlot: string | null;
  lastStartedAtMs: number | null;
  lastFinishedAtMs: number | null;
  lastStatus: "ok" | "error" | "running" | null;
  lastError: string | null;
  updatedAtMs: number;
};

export type CronGateTickResult =
  | {
      skipped: "quiet_hours";
      quietHoursUntilMs: number;
      dueJobs: [];
    }
  | {
      skipped: null;
      day: string;
      hourSlot: string;
      dueJobs: CronGateJobKey[];
    };

/** Where a singleton sweep chain stands, recorded as each page acquires its slot. */
type CronGateSweepProgressInput = {
  /** True for a chain's first page: the page count restarts. */
  fresh: boolean;
  phase: string | null;
  processed: number | null;
};

export type CronGateSweepProgress = {
  pool: string;
  startedAtMs: number;
  pages: number;
  phase: string | null;
  processed: number | null;
  updatedAtMs: number;
};

export type CronGateStatus = {
  nowMs: number;
  quietHoursUntilMs: number | null;
  gates: CronGateProviderState[];
  jobs: CronGateJobRecord[];
  activeSlots: Record<string, number>;
  /** Progress of each pool whose singleton sweep holds a live slot. */
  sweeps: CronGateSweepProgress[];
};

/**
 * Household-wide settings the singleton holds, one authoritative value each.
 * - `parcelHouseholdDefaultPartyId`: the member whose Parcel account registers
 *   Shipments that have no purchaser account of their own.
 * - `aiModelPricingSnapshot`: out-of-band projected `<5 KB` JSON snapshot of
 *   `models.dev` pricing (`cost` + `limit`), keyed by the declared `AI_MODELS`
 *   fingerprint so cold Worker isolates skip downloading the 7 MB catalog.
 */
export type CronGateSettingKey =
  | "parcelHouseholdDefaultPartyId"
  | "aiModelPricingSnapshot";

export interface CronGateRpc {
  tick(scheduledTimeMs: number): Promise<CronGateTickResult>;
  checkProviderGate(
    provider: CronGateProviderKey,
    options?: { respectQuietHours?: boolean; nowMs?: number },
  ): Promise<CronGateAdmission>;
  recordProviderOutcome(
    provider: CronGateProviderKey,
    outcome: CronGateProviderOutcome,
    nowMs?: number,
  ): Promise<CronGateProviderState>;
  clearProviderGate(
    provider: CronGateProviderKey,
    nowMs?: number,
  ): Promise<CronGateProviderState>;
  /** Acquire or, under the token already held, renew the holder's lease. */
  acquireSlot(
    pool: string,
    holderId: string,
    leaseToken: string,
    options?: CronGateSlotOptions,
  ): Promise<CronGateSlotResult>;
  /** True when `leaseToken` owned the holder's lease and it is now released. */
  releaseSlot(
    pool: string,
    holderId: string,
    leaseToken: string,
  ): Promise<boolean>;
  activeSlotCount(pool: string, nowMs?: number): Promise<number>;
  recordJobOutcome(
    jobKey: CronGateJobKey,
    outcome: {
      startedAtMs?: number | null;
      finishedAtMs?: number | null;
      status: "ok" | "error" | "running";
      error?: string | null;
    },
    nowMs?: number,
  ): Promise<void>;
  status(nowMs?: number): Promise<CronGateStatus>;
  getSetting(key: CronGateSettingKey): Promise<string | null>;
  /**
   * Writes (or with `null` clears) a setting. With `ifCurrent`, only when the
   * stored value still equals it, so a stale caller never clobbers a newer one.
   */
  setSetting(
    key: CronGateSettingKey,
    value: string | null,
    options?: { ifCurrent?: string | null; nowMs?: number },
  ): Promise<{ applied: boolean; value: string | null }>;
}
