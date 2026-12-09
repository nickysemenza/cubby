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
export type CronGateSweepProgressInput = {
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
  acquireSlot(
    pool: string,
    holderId: string,
    options?: CronGateSlotOptions,
  ): Promise<CronGateSlotResult>;
  releaseSlot(pool: string, holderId: string): Promise<void>;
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
}
