import { fromPartial } from "@total-typescript/shoehorn";

import type { DatabaseChanges } from "~/lib/doorbell";
import {
  kernelWakeOfferWins,
  type KernelWakeMarker,
} from "~/server/db/freshness/kernel-wake";
import type {
  CachedDoorbellSession,
  DatabaseFreshnessRpc,
  ObservabilitySnapshot,
  DoorbellSessionEntry,
} from "~/server/db/freshness/rpc";

type RecoveryWake = Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0];

/**
 * The household `DB_FRESHNESS` owner in memory for Node integration tests.
 * It shares the Durable Object's pending-wake rule; alarms, replay fencing by
 * batch id and doorbell sockets belong to the Durable Object's own tests.
 */
export class DatabaseFreshnessFake implements DatabaseFreshnessRpc {
  kernelWake: KernelWakeMarker | undefined;
  mailCheck: string | undefined;
  readonly recoveries = new Map<string, RecoveryWake>();
  readonly claimed = new Set<string>();
  readonly changes: DatabaseChanges[] = [];

  /** The `DB_FRESHNESS` binding for `setCfEnv`. */
  get namespace(): Env["DB_FRESHNESS"] {
    return fromPartial({ getByName: () => this });
  }

  private readonly invalidated = new Map<string, number>();
  private readonly snapshots = new Map<string, ObservabilitySnapshot>();
  async readObservabilitySnapshot(key: string) {
    if (!this.invalidated.has(key)) this.invalidated.set(key, 0);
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
  async lastMailCheck() {
    return this.mailCheck;
  }

  async acknowledgeMailCheck(key: string) {
    await this.markObservabilitySnapshotDirty(["sources"]);
    if (!this.mailCheck || this.mailCheck < key) this.mailCheck = key;
  }

  async publishChanges(changes: DatabaseChanges) {
    await this.markObservabilitySnapshotDirty();
    this.changes.push(changes);
  }

  async armWakeRecovery(input: RecoveryWake) {
    if (!this.recoveries.has(input.token))
      this.recoveries.set(input.token, input);
  }

  async hasPendingWakeRecovery(token: string) {
    return this.recoveries.has(token);
  }

  async claimWakeRecoveryBatch(_id: string, tokens: readonly string[]) {
    const claimed = [...new Set(tokens)].filter(
      (token) => this.recoveries.has(token) && !this.claimed.has(token),
    );
    for (const token of claimed) this.claimed.add(token);
    return claimed;
  }

  async ackWakeRecovery(tokens: readonly string[]) {
    for (const token of tokens) {
      this.recoveries.delete(token);
      this.claimed.delete(token);
    }
  }

  async offerKernelWake(
    input: Parameters<DatabaseFreshnessRpc["offerKernelWake"]>[0],
  ) {
    const marker: KernelWakeMarker = {
      at: input.at,
      ...(input.arm && { token: input.arm.token }),
    };
    if (!kernelWakeOfferWins(this.kernelWake, marker, Date.now())) return null;
    this.kernelWake = marker;
    if (input.arm) await this.armWakeRecovery({ ...input.arm, at: input.at });
    return input.at;
  }

  async clearKernelWake(delivered: readonly string[]) {
    if (this.kernelWake && delivered.includes(this.kernelWake.at))
      this.kernelWake = undefined;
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
    return {
      userId: entry.userId,
      sessionId: entry.sessionId,
      expiresAtMs: entry.expiresAtMs,
    };
  }

  async putCachedDoorbellSession(entry: DoorbellSessionEntry): Promise<void> {
    this.doorbellSessions.set(entry.tokenHash, entry);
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

  async fetch(): Promise<Response> {
    return new Response("Doorbell sockets need the Durable Object", {
      status: 501,
    });
  }
}
