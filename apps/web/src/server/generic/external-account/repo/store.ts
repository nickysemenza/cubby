import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { z } from "zod";

import { settleOutcome } from "~/server/machinery/cron-gate/policy";

import type {
  ExternalAccountGate,
  ExternalAccountGateOutcome,
  ExternalAccountJson,
  ExternalAccountJsonObject,
  ExternalAccountMetaPatch,
  ExternalAccountProvider,
  ExternalAccountQuotaPolicy,
  ExternalAccountQuotaStatus,
  ExternalAccountReservation,
  ExternalAccountReserveOptions,
  ExternalAccountState,
} from "../rpc";
import {
  accountState,
  kvBuffer,
  quotaBucket,
  rateGate,
} from "./external-account-sql-schema";

const SINGLETON = 1;
/** The `meta_json` key holding the connection generation. */
const CONNECTION_GENERATION_KEY = "connectionGeneration";
/** The `meta_json` key a provider sets while its store is full (Parcel's cap). */
const CAP_REACHED_KEY = "capReachedAtMs";
const provider = z.enum(["shop", "parcel"]);
const jsonObject = z.record(z.string(), z.json());
const timestamps = z.array(z.number());

const iso = (ms: number | null | undefined) =>
  ms != null && ms > 0 ? new Date(ms).toISOString() : null;

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // SILENT: a malformed stored value reads as absent rather than failing the account.
    return null;
  }
}

export type ExternalAccountWrite = {
  provider: ExternalAccountProvider;
  connected?: boolean;
  /** `undefined` keeps the stored credentials; `null` clears them. */
  credentials?: ExternalAccountJsonObject | null;
  accountLabel?: string | null;
  meta?: ExternalAccountJsonObject | null;
};

/**
 * The account object's SQLite: credentials, the provider gate, exact quota
 * windows and provider buffers. Every method is synchronous so callers can
 * compose several inside one `transaction`.
 */
export class ExternalAccountStore {
  private readonly db;

  constructor(private readonly storage: DurableObjectStorage) {
    // Bound parameters include credentials; SQLite errors must never echo them.
    this.db = drizzle(storage, { paramsInErrors: false });
  }

  transaction<T>(run: () => T): T {
    return this.storage.transactionSync(run);
  }

  // account_state

  private accountRow() {
    return (
      this.db
        .select()
        .from(accountState)
        .where(eq(accountState.id, SINGLETON))
        .get() ?? null
    );
  }

  provider(): ExternalAccountProvider | null {
    return provider.safeParse(this.accountRow()?.provider).data ?? null;
  }

  connected(): boolean {
    return this.accountRow()?.connected ?? false;
  }

  accountState(): ExternalAccountState {
    const row = this.accountRow();
    return {
      provider: provider.safeParse(row?.provider).data ?? null,
      connected: row?.connected ?? false,
      hasCredentials: row?.credentialsJson != null,
      accountLabel: row?.accountLabel ?? null,
      meta: jsonObject.safeParse(parseJson(row?.metaJson ?? null)).data ?? null,
      updatedAt: iso(row?.updatedAtMs),
    };
  }

  credentials(): ExternalAccountJsonObject | null {
    return (
      jsonObject.safeParse(
        parseJson(this.accountRow()?.credentialsJson ?? null),
      ).data ?? null
    );
  }

  writeAccount(write: ExternalAccountWrite, now = Date.now()) {
    const existing = this.accountRow();
    const credentialsJson =
      write.credentials === undefined
        ? (existing?.credentialsJson ?? null)
        : write.credentials === null
          ? null
          : JSON.stringify(write.credentials);
    const metaJson =
      write.meta === undefined
        ? (existing?.metaJson ?? null)
        : write.meta === null
          ? null
          : JSON.stringify(write.meta);
    const row = {
      id: SINGLETON,
      provider: write.provider,
      connected:
        write.connected ??
        (write.credentials === undefined
          ? (existing?.connected ?? false)
          : write.credentials !== null),
      credentialsJson,
      accountLabel:
        write.accountLabel === undefined
          ? (existing?.accountLabel ?? null)
          : write.accountLabel,
      metaJson,
      updatedAtMs: now,
    };
    this.db
      .insert(accountState)
      .values(row)
      .onConflictDoUpdate({ target: accountState.id, set: row })
      .run();
  }

  /** Merges keys into the stored meta (`null` deletes one) in one transaction. */
  patchMeta(
    provider: ExternalAccountProvider,
    patch: ExternalAccountMetaPatch,
    now = Date.now(),
  ) {
    this.transaction(() => this.patchMetaInTransaction(provider, patch, now));
  }

  /** `patchMeta` for a caller already inside a transaction. */
  patchMetaInTransaction(
    provider: ExternalAccountProvider,
    patch: ExternalAccountMetaPatch,
    now = Date.now(),
  ) {
    const meta: ExternalAccountJsonObject = { ...this.accountState().meta };
    for (const [key, value] of Object.entries(patch))
      if (value === null) delete meta[key];
      else meta[key] = value;
    this.writeAccount({ provider, meta }, now);
  }

  /**
   * The connection's generation: every credential change and disconnect bumps
   * it, so work begun under an older key or a since-dropped connection can
   * tell it is stale.
   */
  connectionGeneration(): number {
    const value = this.accountState().meta?.[CONNECTION_GENERATION_KEY];
    return typeof value === "number" && Number.isInteger(value) ? value : 0;
  }

  /** Bumps the generation inside the caller's transaction; returns the new one. */
  bumpConnectionGenerationInTransaction(
    provider: ExternalAccountProvider,
    now = Date.now(),
  ): number {
    const next = this.connectionGeneration() + 1;
    this.patchMetaInTransaction(
      provider,
      { [CONNECTION_GENERATION_KEY]: next },
      now,
    );
    return next;
  }

  // rate_gate

  private gateRow() {
    return (
      this.db
        .select()
        .from(rateGate)
        .where(eq(rateGate.id, SINGLETON))
        .get() ?? {
        id: SINGLETON,
        status: "open",
        streak: 0,
        blockedUntilMs: null,
        upstream429Count: 0,
        localDeferralCount: 0,
        lastErrorDetail: null,
        updatedAtMs: 0,
      }
    );
  }

  private writeGate(row: typeof rateGate.$inferInsert) {
    this.db
      .insert(rateGate)
      .values({ ...row, id: SINGLETON })
      .onConflictDoUpdate({ target: rateGate.id, set: row })
      .run();
  }

  /** Milliseconds until the gate admits a call; 0 while it is open. */
  retryAfterMs(now = Date.now()): number {
    return Math.max(0, (this.gateRow().blockedUntilMs ?? 0) - now);
  }

  blockedUntilMs(): number | null {
    return this.gateRow().blockedUntilMs;
  }

  /** The gate; `connected` lets a provider judge its credentials at read time. */
  gate(now = Date.now(), connected = this.connected()): ExternalAccountGate {
    const row = this.gateRow();
    const blocked =
      row.blockedUntilMs !== null && row.blockedUntilMs > now
        ? row.blockedUntilMs
        : null;
    return {
      provider: this.provider(),
      connected,
      status: !connected
        ? "disconnected"
        : blocked === null
          ? "open"
          : row.status === "funding"
            ? "funding"
            : "rate_limited",
      retryAt: iso(blocked),
      streak: row.streak,
      upstream429Count: row.upstream429Count,
      localDeferralCount: row.localDeferralCount,
      lastErrorDetail: row.lastErrorDetail,
      updatedAt: iso(row.updatedAtMs),
    };
  }

  /** Records one call outcome; returns the wait now in force, in ms. */
  settle(outcome: ExternalAccountGateOutcome, now = Date.now()): number {
    return this.transaction(() => this.settleInTransaction(outcome, now));
  }

  private settleInTransaction(
    outcome: ExternalAccountGateOutcome,
    now: number,
  ): number {
    const row = this.gateRow();
    if (outcome.kind === "ok") {
      // A success never lifts a block another in-flight call just recorded.
      this.writeGate({
        ...row,
        streak: 0,
        lastErrorDetail: null,
        updatedAtMs: now,
      });
      return this.retryAfterMs(now);
    }
    if (outcome.kind === "deferred") {
      this.writeGate({
        ...row,
        localDeferralCount: row.localDeferralCount + 1,
        lastErrorDetail: outcome.detail ?? row.lastErrorDetail,
        updatedAtMs: now,
      });
      return this.retryAfterMs(now);
    }
    const settled = settleOutcome(
      {
        streak: row.streak,
        blockedUntilMs: row.blockedUntilMs,
        upstream429Count: row.upstream429Count,
      },
      {
        kind: outcome.kind,
        baseMs: outcome.baseMs,
        retryAfterMs: outcome.retryAfterMs ?? null,
        maxBackoffMs: outcome.maxBackoffMs,
        upstream: outcome.upstream,
      },
      now,
    );
    this.writeGate({
      ...row,
      status: settled.status,
      streak: settled.streak,
      blockedUntilMs: settled.blockedUntilMs,
      upstream429Count: settled.upstream429Count,
      lastErrorDetail: outcome.detail ?? row.lastErrorDetail,
      updatedAtMs: now,
    });
    return Math.max(0, (settled.blockedUntilMs ?? now) - now);
  }

  recordErrorDetail(detail: string, now = Date.now()) {
    this.writeGate({
      ...this.gateRow(),
      lastErrorDetail: detail,
      updatedAtMs: now,
    });
  }

  /** Lifts the block and backoff streak; lifetime counters stay. */
  clearRateLimit(now = Date.now()) {
    this.writeGate({
      ...this.gateRow(),
      status: "open",
      streak: 0,
      blockedUntilMs: null,
      lastErrorDetail: null,
      updatedAtMs: now,
    });
  }

  // quota_bucket

  private windowStart(policy: ExternalAccountQuotaPolicy, now: number) {
    return policy.alignment === "utc_day"
      ? Math.floor(now / policy.windowMs) * policy.windowMs
      : now - policy.windowMs;
  }

  private quotaEntries(policy: ExternalAccountQuotaPolicy, now: number) {
    const row = this.db
      .select()
      .from(quotaBucket)
      .where(eq(quotaBucket.bucketKey, policy.bucketKey))
      .get();
    const start = this.windowStart(policy, now);
    const stored = timestamps.safeParse(parseJson(row?.timestampsJson ?? null));
    return (stored.data ?? []).filter((at) =>
      policy.alignment === "utc_day" ? at >= start : at > start,
    );
  }

  private quotaStatusOf(
    policy: ExternalAccountQuotaPolicy,
    entries: readonly number[],
    now: number,
  ): ExternalAccountQuotaStatus {
    const used = entries.length;
    const remaining = Math.max(0, policy.limit - used);
    let resetAt: number | null = null;
    if (remaining === 0)
      resetAt =
        policy.alignment === "utc_day"
          ? this.windowStart(policy, now) + policy.windowMs
          : // The admission that frees a slot is the one `limit` places back.
            (entries[used - policy.limit] ?? now) + policy.windowMs;
    return {
      ...policy,
      used,
      remaining,
      resetAt: resetAt === null ? null : new Date(resetAt).toISOString(),
    };
  }

  private writeQuota(
    policy: ExternalAccountQuotaPolicy,
    entries: readonly number[],
    now: number,
  ) {
    const row = {
      bucketKey: policy.bucketKey,
      windowMs: policy.windowMs,
      limitCount: policy.limit,
      alignment: policy.alignment,
      timestampsJson: JSON.stringify(entries),
      updatedAtMs: now,
    };
    this.db
      .insert(quotaBucket)
      .values(row)
      .onConflictDoUpdate({ target: quotaBucket.bucketKey, set: row })
      .run();
  }

  quotaStatus(
    policies: readonly ExternalAccountQuotaPolicy[],
    now = Date.now(),
  ): ExternalAccountQuotaStatus[] {
    return policies.map((policy) =>
      this.quotaStatusOf(policy, this.quotaEntries(policy, now), now),
    );
  }

  /**
   * Gate, connection and every quota checked, then all reserved, in one
   * transaction. `connectionGeneration` refuses work begun under an older
   * connection; `rejectIfCapPaused` refuses while the provider's store is full,
   * in the same transaction that would spend the quota.
   */
  reserve(
    policies: readonly ExternalAccountQuotaPolicy[],
    now = Date.now(),
    options: ExternalAccountReserveOptions = {},
  ): ExternalAccountReservation {
    return this.transaction((): ExternalAccountReservation => {
      if (!this.connected()) return { ok: false, reason: "disconnected" };
      if (
        options.connectionGeneration !== undefined &&
        options.connectionGeneration !== this.connectionGeneration()
      )
        return { ok: false, reason: "disconnected" };
      if (
        options.rejectIfCapPaused &&
        this.accountState().meta?.[CAP_REACHED_KEY] != null
      )
        return { ok: false, reason: "cap_paused" };
      const gate = this.gateRow();
      if (gate.blockedUntilMs !== null && gate.blockedUntilMs > now) {
        this.settleInTransaction({ kind: "deferred" }, now);
        return {
          ok: false,
          reason: gate.status === "funding" ? "funding" : "rate_limited",
          retryAfterMs: gate.blockedUntilMs - now,
        };
      }
      const buckets = policies.map((policy) => ({
        policy,
        entries: this.quotaEntries(policy, now),
      }));
      const statuses = buckets.map(({ policy, entries }) =>
        this.quotaStatusOf(policy, entries, now),
      );
      // The bucket that frees up last decides how long the caller waits.
      const exhausted = statuses
        .filter((status) => status.remaining === 0)
        .map((status) => ({
          bucketKey: status.bucketKey,
          resetAtMs: status.resetAt ? Date.parse(status.resetAt) : now,
        }))
        .sort((a, b) => b.resetAtMs - a.resetAtMs)[0];
      if (exhausted) {
        this.settleInTransaction(
          { kind: "deferred", detail: `${exhausted.bucketKey} quota reached` },
          now,
        );
        return {
          ok: false,
          reason: "quota_exhausted",
          bucketKey: exhausted.bucketKey,
          retryAfterMs: Math.max(0, exhausted.resetAtMs - now),
          quotas: statuses,
        };
      }
      const reserved = buckets.map(({ policy, entries }) => {
        const next = [...entries, now];
        this.writeQuota(policy, next, now);
        return this.quotaStatusOf(policy, next, now);
      });
      return { ok: true, quotas: reserved, credentials: this.credentials() };
    });
  }

  clearQuotas() {
    this.db.delete(quotaBucket).run();
  }

  // kv_buffer

  getKv(key: string): unknown {
    const row = this.db
      .select({ valueJson: kvBuffer.valueJson })
      .from(kvBuffer)
      .where(eq(kvBuffer.key, key))
      .get();
    return row ? parseJson(row.valueJson) : null;
  }

  setKv(key: string, value: ExternalAccountJson | object, now = Date.now()) {
    const row = { key, valueJson: JSON.stringify(value), updatedAtMs: now };
    this.db
      .insert(kvBuffer)
      .values(row)
      .onConflictDoUpdate({ target: kvBuffer.key, set: row })
      .run();
  }

  deleteKv(...keys: string[]): boolean {
    let deleted = false;
    for (const key of keys) {
      const removed = this.db
        .delete(kvBuffer)
        .where(eq(kvBuffer.key, key))
        .returning({ key: kvBuffer.key })
        .all();
      deleted ||= removed.length > 0;
    }
    return deleted;
  }

  listKv(prefix: string): { key: string; value: unknown }[] {
    return this.db
      .select()
      .from(kvBuffer)
      .where(sql`substr(${kvBuffer.key}, 1, ${prefix.length}) = ${prefix}`)
      .orderBy(kvBuffer.key)
      .all()
      .map((row) => ({ key: row.key, value: parseJson(row.valueJson) }));
  }

  /** Drops every provider buffer: pending pages, pacing and the burst schedule. */
  clearKv() {
    this.db.delete(kvBuffer).run();
  }
}
