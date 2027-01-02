import type { SqlStorage } from "@cloudflare/workers-types";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";

import { householdLocalDate } from "~/lib/household-date";
import {
  daytimeSyncSlotHour,
  EVENING_SLOT_HOUR,
  householdWeekStart,
} from "~/lib/household-schedule";
import {
  EVERY_FIFTEEN_MINUTES_JOB_KEYS,
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE,
} from "~/lib/schedule-descriptors";

import {
  admission,
  GATE_BASE_BACKOFF_MS,
  quietHoursEndAt,
  settleOutcome,
} from "./policy";
import type {
  CronGateAdmission,
  CronGateJobKey,
  CronGateJobRecord,
  CronGateProviderKey,
  CronGateProviderOutcome,
  CronGateProviderState,
  CronGateRpc,
  CronGateSettingKey,
  CronGateSlotOptions,
  CronGateSlotResult,
  CronGateStatus,
  CronGateSweepProgress,
  CronGateTickResult,
  SweepClaimInput,
  SweepClaimResult,
  SweepHold,
  SweepOutcome,
  SweepSettlement,
} from "./rpc";

const DEFAULT_MAX_SLOTS = 4;
const DEFAULT_LEASE_MS = 10 * 60_000;
const PURCHASE_DISCOVERY_JOB = "purchase-discovery";
const PURCHASE_DISCOVERY_POOL = "purchase_discovery";

// Leases once lived in `cron_state` under `slot:<pool>:<holder>` keys; the
// `[slot:, slot;)` half-open range (`;` follows `:`) names those legacy rows.
const LEGACY_SLOT_KEY_PREFIX = "slot:";
const LEGACY_SLOT_KEY_PREFIX_END = "slot;";

const EVERY_FIFTEEN_MINUTES_JOBS: readonly CronGateJobKey[] =
  EVERY_FIFTEEN_MINUTES_JOB_KEYS;
const EVERY_TWO_HOURS_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.every_two_hours;
const TWICE_DAILY_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.twice_daily;
const DAILY_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.daily_upkeep;
const WEEKLY_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.weekly_upkeep;
const ALL_JOBS: readonly CronGateJobKey[] = [
  ...EVERY_FIFTEEN_MINUTES_JOBS,
  ...EVERY_TWO_HOURS_JOBS,
  ...TWICE_DAILY_JOBS,
  ...DAILY_JOBS,
  ...WEEKLY_JOBS,
];

const HOURLY_TICK_STATE_KEY = "hourly:tick";

let householdTimeFormat: Intl.DateTimeFormat | undefined;

function householdLocalHourMinute(instant: Date): {
  hour: number;
  minute: number;
} {
  // oxlint-disable-next-line cubby/no-inline-display-format -- extracts household hour and minute
  householdTimeFormat ??= new Intl.DateTimeFormat("en-US", {
    timeZone: HOUSEHOLD_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  let hour = 0;
  let minute = 0;
  for (const part of householdTimeFormat.formatToParts(instant)) {
    if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
  }
  return { hour, minute };
}

type GateRow = {
  provider: string;
  status: string;
  streak: number;
  blocked_until_ms: number | null;
  upstream_429_count: number;
  updated_at_ms: number;
};

type CronRow = {
  key: string;
  last_slot: string | null;
  last_started_at_ms: number | null;
  last_finished_at_ms: number | null;
  last_status: string | null;
  last_error: string | null;
  expires_at_ms: number | null;
  updated_at_ms: number;
};

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS gate_state (
    provider TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'open',
    streak INTEGER NOT NULL DEFAULT 0,
    blocked_until_ms INTEGER,
    upstream_429_count INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cron_state (
    key TEXT PRIMARY KEY,
    last_slot TEXT,
    last_started_at_ms INTEGER,
    last_finished_at_ms INTEGER,
    last_status TEXT,
    last_error TEXT,
    expires_at_ms INTEGER,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS slot_lease (
    pool TEXT NOT NULL,
    holder TEXT NOT NULL,
    lease_token TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (pool, holder)
  )`,
  `CREATE TABLE IF NOT EXISTS household_setting (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sweep_progress (
    pool TEXT PRIMARY KEY,
    started_at_ms INTEGER NOT NULL,
    pages INTEGER NOT NULL,
    phase TEXT,
    processed INTEGER,
    updated_at_ms INTEGER NOT NULL
  )`,
  // Ownership of a chain whose steps each hold their own `slot_lease` token.
  // It outlives the lease, so work a lost delivery owed stays owed. An idle
  // chain owes nothing; `walked_at_ms` is when its last finished walk began.
  `CREATE TABLE IF NOT EXISTS sweep_chain (
    pool TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    claimed_by TEXT NOT NULL,
    doing INTEGER NOT NULL,
    wanted INTEGER NOT NULL,
    walk_started_at_ms INTEGER NOT NULL,
    walked_at_ms INTEGER NOT NULL DEFAULT 0,
    revivals INTEGER NOT NULL DEFAULT 0,
    revive_after_ms INTEGER NOT NULL DEFAULT 0
  )`,
  // Messages that asked a chain for work, so a replay asks for nothing again.
  `CREATE TABLE IF NOT EXISTS sweep_request (
    pool TEXT NOT NULL,
    message TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    PRIMARY KEY (pool, message)
  )`,
];

/** The one lease holder in a singleton sweep's pool. */
const SWEEP_SLOT_HOLDER_ID = "singleton";

/** Work a sweep chain owes, as bits of `sweep_chain.doing` and `.wanted`. */
const OWES_MAIL = 1;
const OWES_FULL = 2;
const OWES_MANUAL = 4;
/** The step that began its walk, so a redelivery of it begins there too. */
const BEGINS_WALK = 8;
const OWES_TARGETED = 16;
/** Scheduled daily morning full sweep (never routine repair or manual). */
const OWES_SCHEDULED = 32;

/** Clock difference allowed between a repair's sender and this object. */
const REPAIR_CLOCK_MARGIN_MS = 5_000;

/** Longer than the queue takes to deliver one message for the last time. */
const REQUEST_MEMORY_MS = 24 * 60 * 60_000;

type SweepChainRow = {
  token: string;
  claimed_by: string;
  doing: number;
  wanted: number;
  walk_started_at_ms: number;
  walked_at_ms: number;
};

type SlotLeaseRow = {
  holder: string;
  lease_token: string;
  expires_at_ms: number;
};

type SweepProgressRow = {
  pool: string;
  started_at_ms: number;
  pages: number;
  phase: string | null;
  processed: number | null;
  updated_at_ms: number;
};

function asGateStatus(value: string): "open" | "rate_limited" | "funding" {
  if (value === "rate_limited" || value === "funding") return value;
  return "open";
}

function asJobStatus(value: string | null): "ok" | "error" | "running" | null {
  if (value === "ok" || value === "error" || value === "running") return value;
  return null;
}

/**
 * Thin Durable Object implementation replacing HouseholdMachineryDO, RunDO,
 * and ProviderGateDO (ADR 0036). Its main SQLite tables:
 * - `gate_state`: per-provider backoff and rate-limit deadlines
 * - `cron_state`: daytime job dispatch slots and last-run status
 * - `slot_lease`: token-owned concurrency leases per pool and holder
 * - `sweep_chain`: which delivery owns a sweep chain, and what it still owes
 * - `sweep_request`: the messages whose requests a chain has already taken on
 */
export class CronGateDurableObjectImpl implements CronGateRpc {
  private initialized = false;

  constructor(private readonly sql: SqlStorage) {}

  private ensureSchema(): void {
    if (this.initialized) return;
    for (const statement of SCHEMA_SQL) this.sql.exec(statement);
    // Legacy `cron_state` leases carry no token; they are short-lived, so drop them.
    this.sql.exec(
      `DELETE FROM cron_state WHERE key >= ? AND key < ?`,
      LEGACY_SLOT_KEY_PREFIX,
      LEGACY_SLOT_KEY_PREFIX_END,
    );
    this.initialized = true;
  }

  /**
   * Read-only schema check for `status()` so observing a cold Durable Object
   * never writes DDL or deletes legacy rows.
   */
  private hasReadTables(): boolean {
    if (this.initialized) return true;
    const rows = [
      ...this.sql.exec<{ count: number }>(
        `SELECT count(*) AS count FROM sqlite_master
         WHERE type = 'table'
           AND name IN ('gate_state', 'cron_state', 'slot_lease', 'sweep_progress')`,
      ),
    ];
    return (rows[0]?.count ?? 0) === 4;
  }

  private getCronRow(key: string): CronRow | null {
    const rows = [
      ...this.sql.exec<CronRow>(
        `SELECT key, last_slot, last_started_at_ms, last_finished_at_ms, last_status, last_error, expires_at_ms, updated_at_ms
         FROM cron_state WHERE key = ?`,
        key,
      ),
    ];
    return rows[0] ?? null;
  }

  private upsertJobSlot(
    jobKey: CronGateJobKey,
    slot: string,
    nowMs: number,
  ): void {
    this.sql.exec(
      `INSERT INTO cron_state (key, last_slot, last_started_at_ms, last_status, updated_at_ms)
       VALUES (?, ?, ?, 'running', ?)
       ON CONFLICT(key) DO UPDATE SET
         last_slot = excluded.last_slot,
         last_started_at_ms = excluded.last_started_at_ms,
         last_status = 'running',
         updated_at_ms = excluded.updated_at_ms`,
      `job:${jobKey}`,
      slot,
      nowMs,
      nowMs,
    );
  }

  async tick(scheduledTimeMs: number): Promise<CronGateTickResult> {
    this.ensureSchema();
    const quietUntil = quietHoursEndAt(scheduledTimeMs);
    if (quietUntil !== null) {
      return {
        skipped: "quiet_hours",
        quietHoursUntilMs: quietUntil,
        dueJobs: [],
      };
    }

    const instant = new Date(scheduledTimeMs);
    const day = householdLocalDate(instant);
    const { hour, minute } = householdLocalHourMinute(instant);
    const hourSlot = `${day}T${String(hour).padStart(2, "0")}`;
    const quarterMinute = Math.floor(minute / 15) * 15;
    const quarterSlot = `${hourSlot}:${String(quarterMinute).padStart(2, "0")}`;
    const twoHourSlot = `${day}T${String(daytimeSyncSlotHour(hour)).padStart(2, "0")}`;
    const halfDaySlot = `${day}:${hour >= EVENING_SLOT_HOUR ? "pm" : "am"}`;
    const weekSlot = householdWeekStart(day);

    const existingHourly = this.getCronRow(HOURLY_TICK_STATE_KEY);
    const hourlyDue =
      !existingHourly?.last_slot || existingHourly.last_slot < hourSlot;
    if (hourlyDue) {
      this.sql.exec(
        `INSERT INTO cron_state (key, last_slot, last_started_at_ms, last_status, updated_at_ms)
         VALUES (?, ?, ?, 'ok', ?)
         ON CONFLICT(key) DO UPDATE SET
           last_slot = excluded.last_slot,
           last_started_at_ms = excluded.last_started_at_ms,
           last_status = 'ok',
           updated_at_ms = excluded.updated_at_ms`,
        HOURLY_TICK_STATE_KEY,
        hourSlot,
        scheduledTimeMs,
        scheduledTimeMs,
      );
    }

    const dueJobs: CronGateJobKey[] = [];

    for (const jobKey of EVERY_FIFTEEN_MINUTES_JOBS) {
      const existing = this.getCronRow(`job:${jobKey}`);
      if (!existing?.last_slot || existing.last_slot < quarterSlot) {
        dueJobs.push(jobKey);
        this.upsertJobSlot(jobKey, quarterSlot, scheduledTimeMs);
      }
    }

    for (const jobKey of EVERY_TWO_HOURS_JOBS) {
      const existing = this.getCronRow(`job:${jobKey}`);
      if (!existing?.last_slot || existing.last_slot < twoHourSlot) {
        dueJobs.push(jobKey);
        this.upsertJobSlot(jobKey, twoHourSlot, scheduledTimeMs);
      }
    }

    for (const jobKey of TWICE_DAILY_JOBS) {
      const existing = this.getCronRow(`job:${jobKey}`);
      if (!existing?.last_slot || existing.last_slot < halfDaySlot) {
        dueJobs.push(jobKey);
        this.upsertJobSlot(jobKey, halfDaySlot, scheduledTimeMs);
      }
    }

    for (const jobKey of DAILY_JOBS) {
      const existing = this.getCronRow(`job:${jobKey}`);
      if (!existing?.last_slot || existing.last_slot < day) {
        dueJobs.push(jobKey);
        // Offer discovery again until a delivery claims it or joins a walk.
        if (jobKey !== PURCHASE_DISCOVERY_JOB)
          this.upsertJobSlot(jobKey, day, scheduledTimeMs);
      }
    }

    for (const jobKey of WEEKLY_JOBS) {
      const existing = this.getCronRow(`job:${jobKey}`);
      if (!existing?.last_slot || existing.last_slot < weekSlot) {
        dueJobs.push(jobKey);
        this.upsertJobSlot(jobKey, weekSlot, scheduledTimeMs);
      }
    }

    return {
      skipped: null,
      day,
      hourSlot,
      dueJobs,
      hourlyDue,
      // The daily walk takes over whatever a lost one owed.
      lostDiscovery:
        !dueJobs.includes(PURCHASE_DISCOVERY_JOB) &&
        this.reviveSweep(PURCHASE_DISCOVERY_POOL, scheduledTimeMs),
    };
  }

  async checkProviderGate(
    provider: CronGateProviderKey,
    options?: { respectQuietHours?: boolean; nowMs?: number },
  ): Promise<CronGateAdmission> {
    this.ensureSchema();
    const now = options?.nowMs ?? Date.now();
    const rows = [
      ...this.sql.exec<GateRow>(
        `SELECT provider, status, streak, blocked_until_ms, upstream_429_count, updated_at_ms
         FROM gate_state WHERE provider = ?`,
        provider,
      ),
    ];
    const row = rows[0];
    const status = row ? asGateStatus(row.status) : "open";
    const result = admission({
      now,
      blockedUntilMs: row?.blocked_until_ms ?? null,
      blockedStatus: status === "funding" ? "funding" : "rate_limited",
      respectQuietHours: options?.respectQuietHours ?? false,
    });
    if (result.admitted) return { admitted: true };
    return {
      admitted: false,
      cause: result.cause,
      retryAtMs: result.retryAtMs,
    };
  }

  async recordProviderOutcome(
    provider: CronGateProviderKey,
    outcome: CronGateProviderOutcome,
    nowMs?: number,
  ): Promise<CronGateProviderState> {
    this.ensureSchema();
    const now = nowMs ?? Date.now();
    const rows = [
      ...this.sql.exec<GateRow>(
        `SELECT provider, status, streak, blocked_until_ms, upstream_429_count, updated_at_ms
         FROM gate_state WHERE provider = ?`,
        provider,
      ),
    ];
    const current = rows[0] ?? {
      provider,
      status: "open",
      streak: 0,
      blocked_until_ms: null,
      upstream_429_count: 0,
      updated_at_ms: now,
    };
    const next = settleOutcome(
      {
        streak: current.streak,
        blockedUntilMs: current.blocked_until_ms,
        upstream429Count: current.upstream_429_count,
      },
      outcome.kind === "ok"
        ? { kind: "ok" }
        : {
            kind: outcome.kind,
            baseMs: outcome.baseMs ?? GATE_BASE_BACKOFF_MS,
            retryAfterMs: outcome.retryAfterMs ?? null,
            upstream: outcome.upstream ?? outcome.kind === "rate_limited",
          },
      now,
    );
    this.sql.exec(
      `INSERT INTO gate_state (provider, status, streak, blocked_until_ms, upstream_429_count, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         status = excluded.status,
         streak = excluded.streak,
         blocked_until_ms = excluded.blocked_until_ms,
         upstream_429_count = excluded.upstream_429_count,
         updated_at_ms = excluded.updated_at_ms`,
      provider,
      next.status,
      next.streak,
      next.blockedUntilMs,
      next.upstream429Count,
      now,
    );
    return {
      provider,
      status: next.status,
      streak: next.streak,
      blockedUntilMs: next.blockedUntilMs,
      upstream429Count: next.upstream429Count,
      updatedAtMs: now,
    };
  }

  async clearProviderGate(
    provider: CronGateProviderKey,
    nowMs?: number,
  ): Promise<CronGateProviderState> {
    return this.recordProviderOutcome(provider, { kind: "ok" }, nowMs);
  }

  private pruneExpiredSlots(pool: string, nowMs: number): void {
    this.sql.exec(
      `DELETE FROM slot_lease WHERE pool = ? AND expires_at_ms <= ?`,
      pool,
      nowMs,
    );
  }

  private listPoolSlots(pool: string): SlotLeaseRow[] {
    return [
      ...this.sql.exec<SlotLeaseRow>(
        `SELECT holder, lease_token, expires_at_ms FROM slot_lease WHERE pool = ?`,
        pool,
      ),
    ];
  }

  /**
   * Leases are non-reentrant: a holder with a live lease under another token
   * is refused `already_held`, so a duplicate delivery never shares (or
   * frees) the lease its twin is working under. Acquiring again with the
   * held token renews it, which keeps an RPC retry idempotent.
   */
  async acquireSlot(
    pool: string,
    holderId: string,
    leaseToken: string,
    options?: CronGateSlotOptions,
  ): Promise<CronGateSlotResult> {
    this.ensureSchema();
    const now = options?.nowMs ?? Date.now();
    const maxSlots = options?.maxSlots ?? DEFAULT_MAX_SLOTS;
    const leaseMs = options?.leaseMs ?? DEFAULT_LEASE_MS;

    this.pruneExpiredSlots(pool, now);
    const active = this.listPoolSlots(pool);
    const held = active.find((row) => row.holder === holderId);

    if (held && held.lease_token !== leaseToken) {
      return {
        acquired: false,
        reason: "already_held",
        activeCount: active.length,
        earliestExpiryMs: held.expires_at_ms,
      };
    }
    if (!held && active.length >= maxSlots) {
      let earliestExpiryMs: number | null = null;
      for (const row of active) {
        if (earliestExpiryMs === null || row.expires_at_ms < earliestExpiryMs)
          earliestExpiryMs = row.expires_at_ms;
      }
      return {
        acquired: false,
        reason: "pool_full",
        activeCount: active.length,
        earliestExpiryMs,
      };
    }

    const expiresAtMs = now + leaseMs;
    this.writeLease(pool, holderId, leaseToken, expiresAtMs, now);
    if (options?.progress) this.writeProgress(pool, options.progress, now);
    return {
      acquired: true,
      activeCount: held ? active.length : active.length + 1,
      expiresAtMs,
    };
  }

  private writeLease(
    pool: string,
    holderId: string,
    leaseToken: string,
    expiresAtMs: number,
    now: number,
  ): void {
    this.sql.exec(
      `INSERT INTO slot_lease (pool, holder, lease_token, expires_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(pool, holder) DO UPDATE SET
         lease_token = excluded.lease_token,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms`,
      pool,
      holderId,
      leaseToken,
      expiresAtMs,
      now,
    );
  }

  private writeProgress(
    pool: string,
    progress: NonNullable<CronGateSlotOptions["progress"]>,
    now: number,
  ): void {
    const { fresh, phase, processed } = progress;
    this.sql.exec(
      `INSERT INTO sweep_progress (pool, started_at_ms, pages, phase, processed, updated_at_ms)
       VALUES (?, ?, 1, ?, ?, ?)
       ON CONFLICT(pool) DO UPDATE SET
         started_at_ms = CASE WHEN ? THEN excluded.started_at_ms ELSE sweep_progress.started_at_ms END,
         pages = CASE WHEN ? THEN 1 ELSE sweep_progress.pages + 1 END,
         phase = excluded.phase,
         processed = excluded.processed,
         updated_at_ms = excluded.updated_at_ms`,
      pool,
      now,
      phase,
      processed,
      now,
      fresh ? 1 : 0,
      fresh ? 1 : 0,
    );
  }

  private readChain(pool: string): SweepChainRow | null {
    const [row] = [
      ...this.sql.exec<SweepChainRow>(
        `SELECT token, claimed_by, doing, wanted, walk_started_at_ms, walked_at_ms
         FROM sweep_chain WHERE pool = ?`,
        pool,
      ),
    ];
    return row ?? null;
  }

  /** The pool's live lease expiry, or null once it lapsed. */
  private liveSweepLease(pool: string, now: number): number | null {
    const [row] = [
      ...this.sql.exec<{ expires_at_ms: number }>(
        `SELECT expires_at_ms FROM slot_lease
         WHERE pool = ? AND holder = ? AND expires_at_ms > ?`,
        pool,
        SWEEP_SLOT_HOLDER_ID,
        now,
      ),
    ];
    return row?.expires_at_ms ?? null;
  }

  /**
   * Every step of a chain owns it under a fresh token, and its continuation
   * message names that token, so exactly one message can claim the next step.
   * A replayed or outdated message is `stale`. A redelivery of the message the
   * current owner claimed with waits for that owner's lease, then resumes it.
   *
   * A new request never starts a second chain: the live owner takes it on in
   * `wanted`, which is spent only by a later claim. Work a lost delivery owed
   * passes to whichever request claims the chain after its lease lapsed.
   */
  async claimSweep(
    pool: string,
    input: SweepClaimInput,
  ): Promise<SweepClaimResult> {
    this.ensureSchema();
    const now = input.nowMs ?? Date.now();
    const chain = this.readChain(pool);
    if (
      pool !== PURCHASE_DISCOVERY_POOL ||
      input.ask !== "sweep" ||
      input.manual
    )
      return this.claimSweepStep(pool, input, chain, now);

    const day = householdLocalDate(new Date(now));
    const atMs = input.atMs;
    const dated = atMs !== undefined;
    if (dated) {
      const at = new Date(atMs);
      if (Number.isNaN(at.getTime()) || householdLocalDate(at) !== day)
        return { status: "stale" };
    }
    const existing = this.getCronRow(`job:${PURCHASE_DISCOVERY_JOB}`);
    const pending = !existing?.last_slot || existing.last_slot < day;
    if (dated && !pending && chain?.claimed_by !== input.from)
      return { status: "stale" };

    const result = this.claimSweepStep(pool, input, chain, now, dated);
    if (pending && (result.status === "owned" || result.status === "noted"))
      this.upsertJobSlot(PURCHASE_DISCOVERY_JOB, day, now);
    return result;
  }

  private claimSweepStep(
    pool: string,
    input: SweepClaimInput,
    chain: SweepChainRow | null,
    now: number,
    dated = false,
  ): SweepClaimResult {
    const liveUntil = this.liveSweepLease(pool, now);

    if (chain && chain.claimed_by === input.from) {
      // An empty token marks a step its own delivery gave up on; this
      // delivery's own token is a retried call whose answer was lost.
      if (
        liveUntil !== null &&
        chain.token !== "" &&
        chain.token !== input.token
      )
        return { status: "busy", retryAtMs: liveUntil };
      return this.ownSweep(pool, input, now, chain, true);
    }
    if (input.ask === "continue") {
      if (chain?.token !== input.from) return { status: "stale" };
      return this.ownSweep(pool, input, now, chain, false);
    }
    const owed = chain ? (chain.doing | chain.wanted) & ~BEGINS_WALK : 0;
    // An older Worker's chain holds its lease under a shared token.
    if (!owed && liveUntil !== null && input.ask !== "adopt")
      return { status: "busy", retryAtMs: liveUntil };

    // The daily slot deduplicates dated requests once the chain takes them.
    const asks = dated
      ? owed & OWES_FULL
        ? 0
        : OWES_FULL | OWES_SCHEDULED
      : this.takeRequest(pool, input, chain, owed, now);
    // A failed step reserves time for its queue retry. A member can take over
    // once the step has released its token, even if its retry never arrives.
    const abandonedForMember = input.manual && chain?.token === "";
    if (chain && owed && liveUntil !== null && !abandonedForMember) {
      this.sql.exec(
        `UPDATE sweep_chain SET wanted = ? WHERE pool = ?`,
        chain.wanted | asks,
        pool,
      );
      return { status: "noted" };
    }
    if (!asks && !owed) return { status: "stale" };
    // Work a lost delivery owed starts over, and this message owns it.
    const adoptedAt = !owed && input.ask === "adopt" ? input.atMs : undefined;
    const adopted = adoptedAt !== undefined;
    return this.ownSweep(
      pool,
      input,
      now,
      {
        doing: adopted ? asks : 0,
        wanted: adopted ? 0 : owed | asks,
        walk_started_at_ms: adoptedAt ?? 0,
      },
      false,
    );
  }

  /** The bits a new message adds to a chain, once however often it is delivered. */
  private takeRequest(
    pool: string,
    input: SweepClaimInput,
    chain: SweepChainRow | null,
    owed: number,
    now: number,
  ): number {
    const [taken] = [
      ...this.sql.exec<{ message: string }>(
        `SELECT message FROM sweep_request WHERE pool = ? AND message = ?`,
        pool,
        input.from,
      ),
    ];
    if (taken) return 0;
    this.sql.exec(
      `DELETE FROM sweep_request WHERE at_ms < ?`,
      now - REQUEST_MEMORY_MS,
    );
    this.sql.exec(
      `INSERT INTO sweep_request (pool, message, at_ms) VALUES (?, ?, ?)`,
      pool,
      input.from,
      now,
    );
    const manual = input.manual ? OWES_MANUAL : 0;
    switch (input.ask) {
      case "mail":
        return OWES_MAIL;
      case "sweep":
        // A walk that runs or waits answers it.
        return (
          (owed & OWES_FULL
            ? 0
            : OWES_FULL | (input.manual ? 0 : OWES_SCHEDULED)) | manual
        );
      case "targeted":
        // A change arriving during a full walk queues only a targeted check,
        // never a second full walk.
        return chain && this.walkCovers(chain, input)
          ? 0
          : OWES_TARGETED | manual;
      default:
        return chain && this.walkCovers(chain, input) ? 0 : OWES_FULL | manual;
    }
  }

  /**
   * Whether a full walk that finished or still runs began after the evidence.
   * An older Worker's walk is superseded by any that began no earlier.
   */
  private walkCovers(chain: SweepChainRow, input: SweepClaimInput): boolean {
    if (input.atMs === undefined) return false;
    const margin =
      input.ask === "repair" || input.ask === "targeted"
        ? REPAIR_CLOCK_MARGIN_MS
        : 0;
    return input.atMs + margin <= this.lastWalkStart(chain);
  }

  private lastWalkStart(chain: SweepChainRow): number {
    return chain.doing & OWES_FULL
      ? Math.max(chain.walk_started_at_ms, chain.walked_at_ms)
      : chain.walked_at_ms;
  }

  private ownSweep(
    pool: string,
    input: SweepClaimInput,
    now: number,
    chain: Pick<SweepChainRow, "doing" | "wanted" | "walk_started_at_ms">,
    /** The step runs again, so what it took on is still owed. */
    resumed: boolean,
  ): SweepClaimResult {
    const manual = (chain.doing | chain.wanted) & OWES_MANUAL;
    const mail =
      ((chain.wanted | (resumed ? chain.doing : 0)) & OWES_MAIL) !== 0;
    const walking = (chain.doing & OWES_FULL) !== 0;
    const full = walking || (chain.wanted & OWES_FULL) !== 0;
    const runningTargeted = !full && (chain.doing & OWES_TARGETED) !== 0;
    // Let an in-flight paginated mail-only pass finish before starting a newly
    // queued targeted pass so the mail cursor and obligation are never dropped.
    const runningMailOnly =
      !full && !runningTargeted && (chain.doing & OWES_MAIL) !== 0;
    const targeted =
      !full &&
      !runningMailOnly &&
      (runningTargeted || (chain.wanted & OWES_TARGETED) !== 0);
    const scheduled =
      full &&
      ((walking ? chain.doing : chain.wanted | chain.doing) &
        OWES_SCHEDULED) !==
        0;
    // A full walk takes fresh mail along; a second full walk or targeted check waits for it to end.
    const restart =
      (resumed && (chain.doing & BEGINS_WALK) !== 0) ||
      (full
        ? !walking
        : targeted
          ? !runningTargeted
          : (chain.wanted & OWES_MAIL) !== 0 ||
            (chain.doing & OWES_MAIL) === 0);
    const doing =
      manual |
      (restart ? BEGINS_WALK : 0) |
      (full
        ? OWES_FULL | (mail ? OWES_MAIL : 0) | (scheduled ? OWES_SCHEDULED : 0)
        : targeted
          ? OWES_TARGETED | (mail ? OWES_MAIL : 0)
          : OWES_MAIL);
    const remainingWanted = walking
      ? chain.wanted & (OWES_FULL | OWES_TARGETED | OWES_SCHEDULED)
      : runningMailOnly
        ? chain.wanted & (OWES_FULL | OWES_TARGETED | OWES_SCHEDULED)
        : runningTargeted
          ? chain.wanted & OWES_TARGETED
          : 0;
    const expiresAtMs = now + input.leaseMs;
    this.sql.exec(
      `INSERT INTO sweep_chain (pool, token, claimed_by, doing, wanted, walk_started_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(pool) DO UPDATE SET
         token = excluded.token,
         claimed_by = excluded.claimed_by,
         doing = excluded.doing,
         wanted = excluded.wanted,
         walk_started_at_ms = excluded.walk_started_at_ms`,
      pool,
      input.token,
      input.from,
      doing,
      remainingWanted,
      restart && !resumed ? now : chain.walk_started_at_ms,
    );
    this.writeLease(pool, SWEEP_SLOT_HOLDER_ID, input.token, expiresAtMs, now);
    if (input.progress)
      this.writeProgress(pool, { ...input.progress, fresh: restart }, now);
    return {
      status: "owned",
      expiresAtMs,
      full,
      targeted,
      scheduled,
      restart,
      mail,
      manual: manual !== 0,
    };
  }

  async renewSweep(
    pool: string,
    token: string,
    leaseMs: number,
    nowMs?: number,
  ): Promise<SweepHold> {
    this.ensureSchema();
    const now = nowMs ?? Date.now();
    const chain = this.readChain(pool);
    if (chain?.token !== token) return { held: false };
    // A late heartbeat never shortens the longer lease of a handoff.
    const expiresAtMs = Math.max(
      now + leaseMs,
      this.liveSweepLease(pool, now) ?? 0,
    );
    this.writeLease(pool, SWEEP_SLOT_HOLDER_ID, token, expiresAtMs, now);
    return { held: true, expiresAtMs };
  }

  async pauseSweep(
    pool: string,
    from: string,
    nowMs?: number,
  ): Promise<{ paused: boolean }> {
    this.ensureSchema();
    const chain = this.readChain(pool);
    // A spent step, or a new request that quiet hours turn away.
    if (!chain || (chain.token !== from && chain.claimed_by !== from))
      return { paused: true };
    const twinRuns =
      chain.claimed_by === from &&
      chain.token !== "" &&
      this.liveSweepLease(pool, nowMs ?? Date.now()) !== null;
    if (twinRuns || (chain.doing | chain.wanted) & OWES_MANUAL)
      return { paused: false };
    // One turn reads the bit and frees the chain, so a member either is seen
    // here or finds no owner and starts the sweep.
    this.freeLease(pool);
    return { paused: true };
  }

  async settleSweep(
    pool: string,
    token: string,
    outcome: SweepOutcome,
    nowMs?: number,
  ): Promise<SweepSettlement> {
    this.ensureSchema();
    const now = nowMs ?? Date.now();
    const chain = this.readChain(pool);
    if (chain?.token !== token) return { held: false, more: false };
    // The full walk that just ended answered a member's request for one. What
    // else is wanted is routine and must not run overnight on its account.
    const wanted =
      (chain.doing & OWES_FULL ? chain.wanted & ~OWES_MANUAL : chain.wanted) |
      (outcome.mailWaits ? OWES_MAIL : 0);
    if (outcome.done)
      this.sql.exec(
        `UPDATE sweep_chain SET doing = 0, wanted = ?, walked_at_ms = ?
         WHERE pool = ?`,
        wanted,
        this.lastWalkStart(chain),
        pool,
      );
    else
      this.sql.exec(`UPDATE sweep_chain SET token = '' WHERE pool = ?`, pool);
    // One turn reads `wanted` and frees the chain, so a request either is
    // seen here or finds no owner and starts its own.
    if (outcome.done && wanted === 0) {
      this.sql.exec(
        `UPDATE sweep_chain
         SET token = '', claimed_by = '', wanted = 0, revivals = 0, revive_after_ms = 0
         WHERE pool = ?`,
        pool,
      );
      this.freeLease(pool);
      return { held: true, more: false };
    }
    this.writeLease(
      pool,
      SWEEP_SLOT_HOLDER_ID,
      token,
      now + outcome.leaseMs,
      now,
    );
    return { held: true, more: outcome.done };
  }

  private freeLease(pool: string): void {
    this.sql.exec(
      `DELETE FROM slot_lease WHERE pool = ? AND holder = ?`,
      pool,
      SWEEP_SLOT_HOLDER_ID,
    );
    this.sql.exec(`DELETE FROM sweep_progress WHERE pool = ?`, pool);
  }

  /**
   * Whether to wake a chain that owes work and that no delivery owns. The wait
   * doubles from an hour until a walk finishes, so a second loss on one day is
   * recovered too, and a page that always fails is not walked to every hour.
   */
  private reviveSweep(pool: string, now: number): boolean {
    if (this.liveSweepLease(pool, now) !== null) return false;
    const [lost] = [
      ...this.sql.exec<{ revivals: number }>(
        `SELECT revivals FROM sweep_chain
         WHERE pool = ? AND (doing | wanted) <> 0 AND revive_after_ms <= ?`,
        pool,
        now,
      ),
    ];
    if (!lost) return false;
    this.sql.exec(
      `UPDATE sweep_chain SET revivals = ?, revive_after_ms = ? WHERE pool = ?`,
      lost.revivals + 1,
      now + 2 ** Math.min(lost.revivals, 5) * 60 * 60_000,
      pool,
    );
    return true;
  }

  /** Release only the lease `leaseToken` names; a stale or duplicate caller frees nothing. */
  async releaseSlot(
    pool: string,
    holderId: string,
    leaseToken: string,
  ): Promise<boolean> {
    this.ensureSchema();
    const [held] = [
      ...this.sql.exec<{ holder: string }>(
        `SELECT holder FROM slot_lease WHERE pool = ? AND holder = ? AND lease_token = ?`,
        pool,
        holderId,
        leaseToken,
      ),
    ];
    if (!held) return false;
    this.sql.exec(
      `DELETE FROM slot_lease WHERE pool = ? AND holder = ?`,
      pool,
      holderId,
    );
    this.sql.exec(`DELETE FROM sweep_progress WHERE pool = ?`, pool);
    return true;
  }

  async activeSlotCount(pool: string, nowMs?: number): Promise<number> {
    this.ensureSchema();
    const now = nowMs ?? Date.now();
    this.pruneExpiredSlots(pool, now);
    return this.listPoolSlots(pool).length;
  }

  async recordJobOutcome(
    jobKey: CronGateJobKey,
    outcome: {
      startedAtMs?: number | null;
      finishedAtMs?: number | null;
      status: "ok" | "error" | "running";
      error?: string | null;
    },
    nowMs?: number,
  ): Promise<void> {
    this.ensureSchema();
    const now = nowMs ?? Date.now();
    const existing = this.getCronRow(`job:${jobKey}`);
    this.sql.exec(
      `INSERT INTO cron_state (key, last_slot, last_started_at_ms, last_finished_at_ms, last_status, last_error, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         last_started_at_ms = excluded.last_started_at_ms,
         last_finished_at_ms = excluded.last_finished_at_ms,
         last_status = excluded.last_status,
         last_error = excluded.last_error,
         updated_at_ms = excluded.updated_at_ms`,
      `job:${jobKey}`,
      existing?.last_slot ?? null,
      outcome.startedAtMs ?? existing?.last_started_at_ms ?? now,
      outcome.finishedAtMs ?? (outcome.status === "running" ? null : now),
      outcome.status,
      outcome.error ?? null,
      now,
    );
  }

  private hasSettingTable(): boolean {
    if (this.initialized) return true;
    const rows = [
      ...this.sql.exec<{ count: number }>(
        `SELECT count(*) AS count FROM sqlite_master
         WHERE type = 'table' AND name = 'household_setting'`,
      ),
    ];
    return (rows[0]?.count ?? 0) === 1;
  }

  private readSetting(key: CronGateSettingKey): string | null {
    const [row] = [
      ...this.sql.exec<{ value: string }>(
        `SELECT value FROM household_setting WHERE key = ?`,
        key,
      ),
    ];
    return row?.value ?? null;
  }

  async getSetting(key: CronGateSettingKey): Promise<string | null> {
    if (!this.hasSettingTable()) return null;
    return this.readSetting(key);
  }

  async setSetting(
    key: CronGateSettingKey,
    value: string | null,
    options?: { ifCurrent?: string | null; nowMs?: number },
  ): Promise<{ applied: boolean; value: string | null }> {
    this.ensureSchema();
    // Synchronous SQL in one turn: the compare and the write never interleave.
    const current = this.readSetting(key);
    if (options?.ifCurrent !== undefined && options.ifCurrent !== current)
      return { applied: false, value: current };
    if (value === null)
      this.sql.exec(`DELETE FROM household_setting WHERE key = ?`, key);
    else
      this.sql.exec(
        `INSERT INTO household_setting (key, value, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
        key,
        value,
        options?.nowMs ?? Date.now(),
      );
    return { applied: true, value };
  }

  async status(nowMs?: number): Promise<CronGateStatus> {
    const now = nowMs ?? Date.now();
    if (!this.hasReadTables()) {
      return {
        nowMs: now,
        quietHoursUntilMs: quietHoursEndAt(now),
        gates: [],
        jobs: ALL_JOBS.map((jobKey) => ({
          jobKey,
          lastSlot: null,
          lastStartedAtMs: null,
          lastFinishedAtMs: null,
          lastStatus: null,
          lastError: null,
          updatedAtMs: 0,
        })),
        activeSlots: {},
        activeSlotHolders: {},
        sweeps: [],
      };
    }
    const gates = [
      ...this.sql.exec<GateRow>(
        `SELECT provider, status, streak, blocked_until_ms, upstream_429_count, updated_at_ms
         FROM gate_state ORDER BY provider`,
      ),
    ].map((row): CronGateProviderState => ({
      provider: row.provider,
      status: asGateStatus(row.status),
      streak: row.streak,
      blockedUntilMs: row.blocked_until_ms,
      upstream429Count: row.upstream_429_count,
      updatedAtMs: row.updated_at_ms,
    }));

    const cronRows = [
      ...this.sql.exec<CronRow>(
        `SELECT key, last_slot, last_started_at_ms, last_finished_at_ms, last_status, last_error, expires_at_ms, updated_at_ms
         FROM cron_state`,
      ),
    ];
    const rowByKey = new Map(cronRows.map((row) => [row.key, row]));

    const jobs: CronGateJobRecord[] = ALL_JOBS.map((jobKey) => {
      const row = rowByKey.get(`job:${jobKey}`);
      return {
        jobKey,
        lastSlot: row?.last_slot ?? null,
        lastStartedAtMs: row?.last_started_at_ms ?? null,
        lastFinishedAtMs: row?.last_finished_at_ms ?? null,
        lastStatus: asJobStatus(row?.last_status ?? null),
        lastError: row?.last_error ?? null,
        updatedAtMs: row?.updated_at_ms ?? 0,
      };
    });

    const activeSlots: Record<string, number> = {};
    const activeSlotHolders: Record<string, string[]> = {};
    for (const row of this.sql.exec<{ pool: string; holder: string }>(
      `SELECT pool, holder FROM slot_lease WHERE expires_at_ms > ? ORDER BY pool, updated_at_ms, holder`,
      now,
    )) {
      activeSlots[row.pool] = (activeSlots[row.pool] ?? 0) + 1;
      const list = activeSlotHolders[row.pool];
      if (list) list.push(row.holder);
      else activeSlotHolders[row.pool] = [row.holder];
    }

    // A chain whose lease lapsed without a release keeps no live progress.
    const sweeps = [
      ...this.sql.exec<SweepProgressRow>(
        `SELECT pool, started_at_ms, pages, phase, processed, updated_at_ms
         FROM sweep_progress ORDER BY pool`,
      ),
    ]
      .filter((row) => (activeSlots[row.pool] ?? 0) > 0)
      .map((row): CronGateSweepProgress => ({
        pool: row.pool,
        startedAtMs: row.started_at_ms,
        pages: row.pages,
        phase: row.phase,
        processed: row.processed,
        updatedAtMs: row.updated_at_ms,
      }));

    return {
      nowMs: now,
      quietHoursUntilMs: quietHoursEndAt(now),
      gates,
      jobs,
      activeSlots,
      activeSlotHolders,
      sweeps,
    };
  }
}
