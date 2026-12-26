import type { SqlStorage } from "@cloudflare/workers-types";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE } from "~/server/machinery/schedule-descriptors";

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
} from "./rpc";

const DEFAULT_MAX_SLOTS = 4;
const DEFAULT_LEASE_MS = 10 * 60_000;

// Leases once lived in `cron_state` under `slot:<pool>:<holder>` keys; the
// `[slot:, slot;)` half-open range (`;` follows `:`) names those legacy rows.
const LEGACY_SLOT_KEY_PREFIX = "slot:";
const LEGACY_SLOT_KEY_PREFIX_END = "slot;";

const EVERY_TWO_HOURS_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.every_two_hours;
const TWICE_DAILY_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.twice_daily;
const DAILY_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.daily_upkeep;
const WEEKLY_JOBS: readonly CronGateJobKey[] =
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE.weekly_upkeep;
const ALL_JOBS: readonly CronGateJobKey[] = [
  ...EVERY_TWO_HOURS_JOBS,
  ...TWICE_DAILY_JOBS,
  ...DAILY_JOBS,
  ...WEEKLY_JOBS,
];

/** Sunday YYYY-MM-DD starting the household calendar week containing `day`. */
function householdWeekStart(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const weekday = new Date(Date.UTC(y!, m! - 1, d)).getUTCDay();
  return weekday === 0 ? day : shiftPlainDate(day, -weekday);
}

let householdHourFormat: Intl.DateTimeFormat | undefined;

function householdLocalHour(instant: Date): number {
  // oxlint-disable-next-line cubby/no-inline-display-format -- extracts the household hour
  householdHourFormat ??= new Intl.DateTimeFormat("en-US", {
    timeZone: HOUSEHOLD_TIMEZONE,
    hour: "2-digit",
    hourCycle: "h23",
  });
  return Number(householdHourFormat.format(instant));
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
];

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
 * and ProviderGateDO (ADR 0036). Holds two SQLite tables:
 * - `gate_state`: per-provider backoff and rate-limit deadlines
 * - `cron_state`: daytime job dispatch slots and last-run status
 * - `slot_lease`: token-owned concurrency leases per pool and holder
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
    const hour = householdLocalHour(instant);
    const hourSlot = `${day}T${String(hour).padStart(2, "0")}`;
    // Two-hour daytime buckets aligned to 07:00 PT (07, 09, 11, 13, 15, 17, 19, 21)
    // so Neon can scale to zero between daytime sync windows.
    const twoHourBucket = hour - Math.abs((hour - 7) % 2);
    const twoHourSlot = `${day}T${String(twoHourBucket).padStart(2, "0")}`;
    const halfDaySlot = `${day}:${hour >= 19 ? "pm" : "am"}`;
    const weekSlot = householdWeekStart(day);

    const dueJobs: CronGateJobKey[] = [];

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
    this.sql.exec(
      `INSERT INTO slot_lease (pool, holder, lease_token, expires_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(pool, holder) DO UPDATE SET
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms`,
      pool,
      holderId,
      leaseToken,
      expiresAtMs,
      now,
    );
    if (options?.progress) {
      const { fresh, phase, processed } = options.progress;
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
    return {
      acquired: true,
      activeCount: held ? active.length : active.length + 1,
      expiresAtMs,
    };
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
    for (const row of this.sql.exec<{ pool: string; count: number }>(
      `SELECT pool, count(*) AS count FROM slot_lease WHERE expires_at_ms > ? GROUP BY pool`,
      now,
    )) {
      activeSlots[row.pool] = row.count;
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
      sweeps,
    };
  }
}
