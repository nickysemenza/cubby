import type { ProviderGateStatus } from "@cubby/schemas/provider-gate";

import type { LiveScheduledJobKey } from "~/lib/schedule-descriptors";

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

/**
 * What a delivery asks of a sweep chain:
 * - `continue`: run the chain's next step; `from` is the token that sent it.
 * - `mail`: admit fresh mail now.
 * - `targeted`: changed records at `atMs` need targeted checks (never starts a second full walk).
 * - `repair`: evidence recorded at `atMs` needs a full walk that begins later.
 *   Without `atMs` its age is unknown, so no earlier walk covers it.
 * - `sweep`: a full walk; one already running answers it.
 * - `adopt`: a continuation an older Worker sent without a token, for a walk
 *   that began at `atMs`. A newer walk replaces it; without `atMs` it restarts.
 */
type SweepAsk = "continue" | "mail" | "targeted" | "repair" | "sweep" | "adopt";

export type SweepClaimInput = {
  ask: SweepAsk;
  /** The sending delivery's token, or this message's own ID for a new request. */
  from: string;
  /** Unique to this delivery. It owns the chain until another token replaces it. */
  token: string;
  leaseMs: number;
  atMs?: number;
  manual?: boolean;
  progress?: Omit<CronGateSweepProgressInput, "fresh">;
  nowMs?: number;
};

export type SweepClaimResult =
  | {
      status: "owned";
      expiresAtMs: number;
      /** Whether the chain is a full walk, or a scoped pass (targeted / fresh mail). */
      full: boolean;
      /** Whether this step runs targeted checks for changed records instead of a full walk. */
      targeted?: boolean;
      /** True only for a scheduled daily morning full sweep (never routine repair or manual). */
      scheduled?: boolean;
      /** Begin the walk again; the message's own cursor is spent. */
      restart: boolean;
      /** Fresh mail arrived since the last step claimed. */
      mail: boolean;
      manual: boolean;
    }
  /** Another delivery owns the chain and now owes this request. */
  | { status: "noted" }
  /** This message's twin is still running. Try again once its lease ends. */
  | { status: "busy"; retryAtMs: number }
  /** The chain moved past this message, or a finished walk answered it. */
  | { status: "stale" };

export type SweepHold = { held: true; expiresAtMs: number } | { held: false };

export type SweepOutcome = {
  done: boolean;
  leaseMs: number;
  /** The walk ended with ready mail it could not admit. */
  mailWaits?: boolean;
};

export type SweepSettlement = {
  held: boolean;
  /** The chain still owes work and expects a continuation from this token. */
  more: boolean;
};

export type CronGateJobKey = LiveScheduledJobKey;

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
      /** Purchase discovery owes work whose message was lost; wake it. */
      lostDiscovery?: boolean;
      /** True on the first daytime tick in each household hour (gates hourly funding/pricing work). */
      hourlyDue?: boolean;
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
  /** Live lease holder IDs per pool (e.g. Run UUIDs in `coordinator`). */
  activeSlotHolders?: Record<string, string[]>;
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
 * - `productCatalogWake`: the earliest reserved continuation for the Product lookup queue.
 */
export type CronGateSettingKey =
  | "parcelHouseholdDefaultPartyId"
  | "aiModelPricingSnapshot"
  | "productCatalogWake";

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
  /** Atomically own a sweep chain's next step, or leave the request with its owner. */
  claimSweep(pool: string, input: SweepClaimInput): Promise<SweepClaimResult>;
  /** Extend the lease while `token` still owns the chain. */
  renewSweep(
    pool: string,
    token: string,
    leaseMs: number,
    nowMs?: number,
  ): Promise<SweepHold>;
  /**
   * End `token`'s step. `done` ends the walk and reports whether a request
   * noted meanwhile still needs a continuation; otherwise the step failed, and
   * only a redelivery of its own message can claim it before `leaseMs` passes.
   */
  settleSweep(
    pool: string,
    token: string,
    outcome: SweepOutcome,
    nowMs?: number,
  ): Promise<SweepSettlement>;
  /**
   * Ask whether quiet hours may hold back the message that `from` names. Only
   * a member's request keeps a chain running overnight. A paused chain frees
   * its lease and keeps what it owes for its next request.
   */
  pauseSweep(
    pool: string,
    from: string,
    nowMs?: number,
  ): Promise<{ paused: boolean }>;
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
