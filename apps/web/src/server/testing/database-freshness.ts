import { fromPartial } from "@total-typescript/shoehorn";

import type { DatabaseChanges } from "~/lib/doorbell";
import type {
  CachedDoorbellSession,
  DatabaseFreshnessRpc,
  DoorbellSessionEntry,
  ObservabilitySnapshot,
} from "~/server/db/freshness/rpc";
import {
  CAPTURE_DOORBELL_TICKET_TTL_MS,
  isCaptureDoorbellTicketHash,
} from "~/server/http/doorbell-session-cache";

/**
 * The household `DB_FRESHNESS` owner in memory for Node integration tests.
 * Covers doorbell change notifications, observability snapshots, and doorbell
 * session caching; wake recovery and scheduling live in `HouseholdMachineryFake`.
 */
export class DatabaseFreshnessFake implements DatabaseFreshnessRpc {
  captureWarmups = 0;
  async warmCaptureCommands() {
    this.captureWarmups++;
  }
  captureNotifications = 0;
  async notifyCaptureCommands() {
    this.captureNotifications++;
    return 0;
  }
  readonly changes: DatabaseChanges[] = [];

  /** The `DB_FRESHNESS` binding for `setCfEnv`. */
  get namespace(): Env["DB_FRESHNESS"] {
    return fromPartial({ getByName: () => this });
  }

  private readonly invalidated = new Map<string, number>();
  private readonly snapshots = new Map<string, ObservabilitySnapshot>();

  async readObservabilitySnapshot(key: string, readOnly = false) {
    if (!readOnly && !this.invalidated.has(key)) this.invalidated.set(key, 0);
    return this.snapshots.get(key) ?? null;
  }

  async writeObservabilitySnapshot(
    key: string,
    version: number,
    payload: string,
    computedAt: string,
  ) {
    if ((this.snapshots.get(key)?.computedAt ?? "") <= computedAt)
      this.snapshots.set(key, {
        version,
        payload,
        computedAt,
        dirty:
          (this.invalidated.get(key) ?? 0) > Date.parse(computedAt) ? 1 : 0,
      });
  }

  async markObservabilitySnapshotDirty(
    keys = [...new Set([...this.invalidated.keys(), ...this.snapshots.keys()])],
  ) {
    for (const key of keys) {
      this.invalidated.set(key, Date.now());
      const row = this.snapshots.get(key);
      if (row) row.dirty = 1;
    }
  }

  async publishChanges(changes: DatabaseChanges) {
    await this.markObservabilitySnapshotDirty();
    this.changes.push(changes);
  }

  readonly doorbellSessions = new Map<string, DoorbellSessionEntry>();

  async getCachedDoorbellSession(
    tokenHash: string,
    nowMs = Date.now(),
  ): Promise<CachedDoorbellSession | null> {
    const entry = this.doorbellSessions.get(tokenHash);
    if (!entry) return null;
    if (
      entry.cachedUntilMs <= nowMs ||
      (entry.expiresAtMs !== null && entry.expiresAtMs <= nowMs)
    ) {
      this.doorbellSessions.delete(tokenHash);
      return null;
    }
    if (isCaptureDoorbellTicketHash(tokenHash))
      this.doorbellSessions.delete(tokenHash);
    return {
      userId: entry.userId,
      sessionId: entry.sessionId,
      expiresAtMs: entry.expiresAtMs,
    };
  }

  async putCachedDoorbellSession(entry: DoorbellSessionEntry): Promise<void> {
    const now = Date.now();
    const cachedUntilMs = isCaptureDoorbellTicketHash(entry.tokenHash)
      ? Math.min(
          entry.cachedUntilMs,
          now + CAPTURE_DOORBELL_TICKET_TTL_MS,
          entry.expiresAtMs ?? Number.POSITIVE_INFINITY,
        )
      : Math.min(
          entry.cachedUntilMs,
          entry.expiresAtMs ?? Number.POSITIVE_INFINITY,
        );
    if (
      cachedUntilMs <= now ||
      (entry.expiresAtMs !== null && entry.expiresAtMs <= now)
    )
      return;
    this.doorbellSessions.set(entry.tokenHash, { ...entry, cachedUntilMs });
  }

  async invalidateDoorbellSessions(filter: {
    sessionId?: string;
    userId?: string;
  }): Promise<void> {
    for (const [tokenHash, entry] of this.doorbellSessions) {
      if (
        (filter.sessionId && entry.sessionId === filter.sessionId) ||
        (filter.userId && entry.userId === filter.userId)
      )
        this.doorbellSessions.delete(tokenHash);
    }
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response("Doorbell sockets need the Durable Object", {
      status: 501,
    });
  }
}
